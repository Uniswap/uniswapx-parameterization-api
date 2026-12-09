import { CosignedV3DutchOrder, UnsignedV3DutchOrder, V3DutchOrderBuilder } from '@uniswap/uniswapx-sdk';
import { MetricsLogger } from 'aws-embedded-metrics';
import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { default as Logger } from 'bunyan';
import { BigNumber, ethers, Wallet } from 'ethers';

import { Metric, QuoteRequest, QuoteResponse } from '../../../lib/entities';
import { ApiInjector } from '../../../lib/handlers/base/api-handler';
import {
  ContainerInjected,
  HardQuoteHandler,
  HardQuoteRequestBody,
  HardQuoteResponseData,
  RequestInjected,
} from '../../../lib/handlers/hard-quote';
import { Context as FlowContext } from '../../../lib/observability';
import { MockOrderServiceProvider } from '../../../lib/providers/order/mock';
import { MOCK_FILLER_ADDRESS, MockQuoter, Quoter, QuoterType } from '../../../lib/quoters';
import { fakeContext, FakeContext, FakeCosigner, hardQuoteContainer } from '../../fakes';

const ID = 'test';
const QUOTE_ID = 'a83f397c-8ef4-4801-a9b7-6e79155049f6';
const CHAIN_ID = 42161;
const CURRENT_BLOCK = 1_000_000;
// USDT and WBTC on Arbitrum One.
const TOKEN_IN = '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9';
const TOKEN_OUT = '0x2f2a2543B76A4166549F7aaB2e75Bef0aefC5B0f';
const FEE_RECIPIENT = '0x000000000000000000000000000000000000fee1';
const RAW_AMOUNT = BigNumber.from('1000000000000000000');
const FEE_AMOUNT = BigNumber.from('1000');
const NON_ZERO_BASE_FEE = ethers.utils.parseUnits('10000', 'gwei');
const NON_ZERO_ADJUSTMENT = BigNumber.from(1_000_000);
const ZERO = BigNumber.from(0);

const logger = Logger.createLogger({ name: 'test' });
logger.level(Logger.FATAL);

interface GasAdjustment {
  startingBaseFee: BigNumber;
  inputAdjustment: BigNumber;
  outputAdjustments: [BigNumber, BigNumber];
}

const GAS_ADJUSTMENT_DISABLED: GasAdjustment = {
  startingBaseFee: ZERO,
  inputAdjustment: ZERO,
  outputAdjustments: [ZERO, ZERO],
};

// A swapper output plus a fee output, so a non-zero adjustment can be placed on either one.
const buildOrder = (cosigner: string, gas: GasAdjustment): UnsignedV3DutchOrder => {
  const now = Math.floor(new Date().getTime() / 1000);
  return new V3DutchOrderBuilder(CHAIN_ID)
    .cosigner(cosigner)
    .deadline(now + 1000)
    .swapper(ethers.constants.AddressZero)
    .nonce(BigNumber.from(100))
    .startingBaseFee(gas.startingBaseFee)
    .input({
      token: TOKEN_IN,
      startAmount: RAW_AMOUNT,
      curve: { relativeBlocks: [], relativeAmounts: [] },
      maxAmount: RAW_AMOUNT,
      adjustmentPerGweiBaseFee: gas.inputAdjustment,
    })
    .output({
      token: TOKEN_OUT,
      startAmount: RAW_AMOUNT,
      curve: { relativeBlocks: [4], relativeAmounts: [BigInt(4)] },
      recipient: ethers.constants.AddressZero,
      minAmount: RAW_AMOUNT.sub(4),
      adjustmentPerGweiBaseFee: gas.outputAdjustments[0],
    })
    .output({
      token: TOKEN_OUT,
      startAmount: FEE_AMOUNT,
      curve: { relativeBlocks: [], relativeAmounts: [] },
      recipient: FEE_RECIPIENT,
      minAmount: FEE_AMOUNT,
      adjustmentPerGweiBaseFee: gas.outputAdjustments[1],
    })
    .buildPartial();
};

/** Quotes 2:1, which beats the order's price, and records every request it is asked to price. */
class RecordingQuoter implements Quoter {
  public readonly requests: QuoteRequest[] = [];
  private readonly inner = new MockQuoter(logger, 2, 1);

  public async quote(ctx: FlowContext, request: QuoteRequest): Promise<QuoteResponse[]> {
    this.requests.push(request);
    return this.inner.quote(ctx, request);
  }

  public type(): QuoterType {
    return QuoterType.TEST;
  }
}

describe('Quote handler: Dutch V3 gas adjustment', () => {
  const swapperWallet = Wallet.createRandom();
  const cosignerWallet = Wallet.createRandom();

  let cosigner: FakeCosigner;
  let quoter: RecordingQuoter;
  let orderService: MockOrderServiceProvider;
  let fakes: FakeContext;
  let putMetric: jest.SpyInstance;

  beforeEach(() => {
    cosigner = new FakeCosigner(cosignerWallet);
    quoter = new RecordingQuoter();
    orderService = new MockOrderServiceProvider();
    fakes = fakeContext(ID);
    putMetric = jest.spyOn(MetricsLogger.prototype, 'putMetric');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const post = async (order: UnsignedV3DutchOrder, forceOpenOrder?: boolean): Promise<APIGatewayProxyResult> => {
    const { types, domain, values } = order.permitData();
    const body: HardQuoteRequestBody = {
      requestId: QUOTE_ID,
      quoteId: QUOTE_ID,
      tokenInChainId: CHAIN_ID,
      tokenOutChainId: CHAIN_ID,
      encodedInnerOrder: order.serialize(),
      innerSig: await swapperWallet._signTypedData(domain, types, values),
      ...(forceOpenOrder !== undefined && { forceOpenOrder }),
    };
    const provider = {
      getBlockNumber: jest.fn().mockResolvedValue(CURRENT_BLOCK),
    } as unknown as ethers.providers.StaticJsonRpcProvider;
    const requestInjected = { log: logger, requestId: ID, ctx: fakes.ctx } as unknown as RequestInjected;
    const injector = {
      getContainerInjected: () =>
        hardQuoteContainer({
          quoters: [quoter],
          cosignerFactory: cosigner.factory(),
          orderServiceProvider: orderService,
          chainIdRpcMap: new Map([[CHAIN_ID, provider]]),
        }),
      getRequestInjected: async () => requestInjected,
    } as unknown as ApiInjector<ContainerInjected, RequestInjected, HardQuoteRequestBody, void>;
    return new HardQuoteHandler('quote', Promise.resolve(injector)).handler(
      { body: JSON.stringify(body) } as APIGatewayProxyEvent,
      {} as unknown as Context
    ) as Promise<APIGatewayProxyResult>;
  };

  const counted = (metric: Metric) => putMetric.mock.calls.filter(([name]) => name === metric).length;

  const expectRefusedBeforeQuoting = (response: APIGatewayProxyResult) => {
    expect(response.statusCode).toBe(400);
    expect(JSON.parse(response.body)).toEqual({
      errorCode: 'VALIDATION_ERROR',
      detail:
        'Gas adjustment is not supported. A Dutch V3 order must set startingBaseFee and every adjustmentPerGweiBaseFee to 0.',
      id: ID,
    });
    expect(quoter.requests).toHaveLength(0);
    expect(cosigner.signedDigests).toHaveLength(0);
    expect(orderService.orders).toHaveLength(0);
    expect(fakes.metrics.emitted(Metric.HARD_QUOTE_GAS_ADJUSTMENT_REJECTED)).toBe(1);
    expect(counted(Metric.QUOTE_400)).toBe(1);
    expect(counted(Metric.QUOTE_500)).toBe(0);
    expect(fakes.logger.atLevel('info').filter((r) => r.msg === 'Invalid order')).toHaveLength(1);
  };

  it.each<[string, GasAdjustment]>([
    ['a non-zero startingBaseFee', { ...GAS_ADJUSTMENT_DISABLED, startingBaseFee: NON_ZERO_BASE_FEE }],
    ['a non-zero input adjustment', { ...GAS_ADJUSTMENT_DISABLED, inputAdjustment: NON_ZERO_ADJUSTMENT }],
    [
      'a non-zero swapper output adjustment',
      { ...GAS_ADJUSTMENT_DISABLED, outputAdjustments: [NON_ZERO_ADJUSTMENT, ZERO] },
    ],
    [
      'a non-zero fee output adjustment',
      { ...GAS_ADJUSTMENT_DISABLED, outputAdjustments: [ZERO, NON_ZERO_ADJUSTMENT] },
    ],
    [
      'gas adjustment on every field',
      {
        startingBaseFee: NON_ZERO_BASE_FEE,
        inputAdjustment: NON_ZERO_ADJUSTMENT,
        outputAdjustments: [NON_ZERO_ADJUSTMENT, NON_ZERO_ADJUSTMENT],
      },
    ],
  ])('answers 400 for an order with %s, before any quoter sees it', async (_name, gas) => {
    const response = await post(buildOrder(cosignerWallet.address, gas));

    expectRefusedBeforeQuoting(response);
  });

  it('refuses a gas-adjusted order on the open-order path too, which skips the RFQ round', async () => {
    const response = await post(
      buildOrder(cosignerWallet.address, { ...GAS_ADJUSTMENT_DISABLED, inputAdjustment: NON_ZERO_ADJUSTMENT }),
      true
    );

    expectRefusedBeforeQuoting(response);
  });

  it('quotes and cosigns an order with gas adjustment disabled', async () => {
    const response = await post(buildOrder(cosignerWallet.address, GAS_ADJUSTMENT_DISABLED));

    expect(response.statusCode).toBe(200);
    expect(quoter.requests).toHaveLength(1);
    expect(cosigner.signedDigests).toHaveLength(1);
    expect(orderService.orders).toHaveLength(1);
    expect(fakes.metrics.emitted(Metric.HARD_QUOTE_GAS_ADJUSTMENT_REJECTED)).toBe(0);

    const body: HardQuoteResponseData = JSON.parse(response.body);
    const cosigned = CosignedV3DutchOrder.parse(body.encodedOrder, CHAIN_ID);
    expect(cosigned.info.cosignerData.exclusiveFiller).toEqual(MOCK_FILLER_ADDRESS);
    expect(cosigned.info.startingBaseFee.isZero()).toBe(true);
    expect(cosigned.info.input.adjustmentPerGweiBaseFee.isZero()).toBe(true);
    expect(cosigned.info.outputs.map((o) => o.adjustmentPerGweiBaseFee.isZero())).toEqual([true, true]);
  });
});
