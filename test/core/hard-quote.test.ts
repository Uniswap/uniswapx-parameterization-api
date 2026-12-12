import { UnsignedV2DutchOrder, UnsignedV3DutchOrder, V3DutchOrderBuilder } from '@uniswap/uniswapx-sdk';
import { default as Logger } from 'bunyan';
import { BigNumber, ethers, Wallet } from 'ethers';

import { HARD_QUOTE_MAX_DEADLINE_SECS } from '../../lib/constants';
import { HardQuoteBL } from '../../lib/core';
import { Metric } from '../../lib/entities';
import { ErrorResponse } from '../../lib/handlers/base';
import { HardQuoteRequestBody } from '../../lib/handlers/hard-quote';
import { OrderServiceProvider, PostOrderArgs, UniswapXServiceResponse } from '../../lib/providers/order';
import { MockQuoter } from '../../lib/quoters';
import { ChainId } from '../../lib/util/chains';
import {
  ErrorCode,
  GasAdjustmentNotSupportedError,
  MalformedOrderError,
  NoQuotesAvailable,
  OrderDeadlineExpired,
  OrderDeadlineTooFarError,
  ZeroInputAmountError,
} from '../../lib/util/errors';
import { fakeContext, FakeCosigner, hardQuoteContainer } from '../fakes';
import { GET_ORDER_RAW_AMOUNT, getOrder, TOKEN_IN, TOKEN_OUT } from '../fixtures/hard-quote';

const logger = Logger.createLogger({ name: 'test' });
logger.level(Logger.FATAL);

/** Order service that answers every post with one scripted response and records what it got. */
class ScriptedOrderService implements OrderServiceProvider {
  public readonly posted: PostOrderArgs[] = [];

  constructor(private readonly response: ErrorResponse | UniswapXServiceResponse) {}

  public async postOrder(args: PostOrderArgs): Promise<ErrorResponse | UniswapXServiceResponse> {
    this.posted.push(args);
    return this.response;
  }
}

describe('HardQuoteBL', () => {
  const swapperWallet = Wallet.createRandom();
  const cosignerWallet = Wallet.createRandom();
  const cosigner = new FakeCosigner(cosignerWallet);

  const signedBody = async (order: UnsignedV2DutchOrder | UnsignedV3DutchOrder): Promise<HardQuoteRequestBody> => {
    const { types, domain, values } = order.permitData();
    return {
      requestId: 'a83f397c-8ef4-4801-a9b7-6e79155049f6',
      tokenInChainId: order.chainId,
      tokenOutChainId: order.chainId,
      encodedInnerOrder: order.serialize(),
      innerSig: await swapperWallet._signTypedData(domain, types, values),
    };
  };

  const requestBody = (): Promise<HardQuoteRequestBody> => signedBody(getOrder({ cosigner: cosignerWallet.address }));

  // A Dutch V3 order on Arbitrum with no decay, no gas adjustment and one output unless a field says otherwise
  const v3Order = (
    fields: {
      deadline?: number;
      startingBaseFee?: number;
      inputStartAmount?: number;
      inputCurve?: { relativeBlocks: number[]; relativeAmounts: bigint[] };
      inputAdjustmentPerGwei?: number;
      outputAdjustmentPerGwei?: number;
      secondOutputAdjustmentPerGwei?: number;
    } = {}
  ): UnsignedV3DutchOrder => {
    const flatCurve = { relativeBlocks: [], relativeAmounts: [] };
    const output = (adjustmentPerGwei = 0) => ({
      token: TOKEN_OUT,
      startAmount: GET_ORDER_RAW_AMOUNT,
      curve: flatCurve,
      recipient: ethers.constants.AddressZero,
      minAmount: GET_ORDER_RAW_AMOUNT,
      adjustmentPerGweiBaseFee: BigNumber.from(adjustmentPerGwei),
    });
    const builder = new V3DutchOrderBuilder(ChainId.ARBITRUM_ONE)
      .cosigner(cosignerWallet.address)
      .deadline(fields.deadline ?? Math.floor(new Date().getTime() / 1000) + 300)
      .swapper(swapperWallet.address)
      .nonce(BigNumber.from(100))
      .startingBaseFee(BigNumber.from(fields.startingBaseFee ?? 0))
      .input({
        token: TOKEN_IN,
        startAmount:
          fields.inputStartAmount === undefined ? GET_ORDER_RAW_AMOUNT : BigNumber.from(fields.inputStartAmount),
        curve: fields.inputCurve ?? flatCurve,
        maxAmount: GET_ORDER_RAW_AMOUNT,
        adjustmentPerGweiBaseFee: BigNumber.from(fields.inputAdjustmentPerGwei ?? 0),
      })
      .output(output(fields.outputAdjustmentPerGwei));
    if (fields.secondOutputAdjustmentPerGwei !== undefined) {
      builder.output(output(fields.secondOutputAdjustmentPerGwei));
    }
    return builder.buildPartial();
  };

  // The block provider a Dutch V3 order needs to be cosigned
  const arbitrumRpcMap = (): Map<ChainId, ethers.providers.StaticJsonRpcProvider> =>
    new Map([
      [
        ChainId.ARBITRUM_ONE,
        { getBlockNumber: async () => 1_000_000 } as unknown as ethers.providers.StaticJsonRpcProvider,
      ],
    ]);

  // A 2:1 quote beats the swapper's price, so the order gets cosigned with an exclusive filler.
  const flow = (orderServiceProvider: OrderServiceProvider, quoters = [new MockQuoter(logger, 2, 1)]): HardQuoteBL =>
    hardQuoteContainer({ quoters, orderServiceProvider, cosignerFactory: cosigner.factory() }).hardQuote;

  it('returns the response body when the order service accepts the order', async () => {
    const { ctx, metrics } = fakeContext();
    const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });

    const outcome = await flow(orderService).getHardQuote(ctx, await requestBody());

    expect(outcome.kind).toEqual('posted');
    expect(orderService.posted).toHaveLength(1);
    expect(metrics.emitted(Metric.QUOTE_200)).toBe(1);
    expect(metrics.emitted(Metric.QUOTE_LATENCY)).toBe(1);
    expect(metrics.emitted(Metric.QUOTE_E2E_LATENCY)).toBe(1);
  });

  it('reports a 4xx from the order service as a rejection, carrying its error', async () => {
    const { ctx, metrics } = fakeContext();
    const error: ErrorResponse = { statusCode: 400, errorCode: ErrorCode.ValidationError, detail: 'rejected' };

    const outcome = await flow(new ScriptedOrderService(error)).getHardQuote(ctx, await requestBody());

    expect(outcome).toEqual({ kind: 'rejected', error });
    expect(metrics.emitted(Metric.QUOTE_400)).toBe(1);
    expect(metrics.emitted(Metric.QUOTE_200)).toBe(0);
  });

  it('reports a 5xx or timeout as indeterminate, never as a rejection', async () => {
    const { ctx, metrics } = fakeContext();
    const error: ErrorResponse = { statusCode: 500, errorCode: ErrorCode.InternalError, detail: 'timed out' };

    const outcome = await flow(new ScriptedOrderService(error)).getHardQuote(ctx, await requestBody());

    expect(outcome).toEqual({ kind: 'indeterminate', error });
    expect(metrics.emitted(Metric.QUOTE_500)).toBe(1);
    expect(metrics.emitted(Metric.QUOTE_400)).toBe(0);
  });

  it('throws NoQuotesAvailable and posts nothing when no quoter answers', async () => {
    const { ctx, metrics } = fakeContext();
    const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });

    await expect(flow(orderService, []).getHardQuote(ctx, await requestBody())).rejects.toBeInstanceOf(
      NoQuotesAvailable
    );
    expect(orderService.posted).toHaveLength(0);
    expect(metrics.emitted(Metric.QUOTE_E2E_LATENCY)).toBe(1);
  });

  it.each([
    ['bytes that are not a complete order', async () => ({ ...(await requestBody()), encodedInnerOrder: '0x' })],
    [
      'an order with no outputs',
      async () => {
        const order = getOrder({ cosigner: cosignerWallet.address, outputs: [] });
        const { types, domain, values } = order.permitData();
        return {
          ...(await requestBody()),
          encodedInnerOrder: order.serialize(),
          innerSig: await swapperWallet._signTypedData(domain, types, values),
        };
      },
    ],
  ])('refuses %s as a MalformedOrderError before quoting, cosigning or posting', async (_name, body) => {
    const { ctx, metrics } = fakeContext();
    const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });
    const quoter = new MockQuoter(logger, 2, 1);
    const quote = jest.spyOn(quoter, 'quote');
    // The cosigner is shared across this describe, so compare against what it had already signed.
    const signedBefore = cosigner.signedDigests.length;

    await expect(flow(orderService, [quoter]).getHardQuote(ctx, await body())).rejects.toBeInstanceOf(
      MalformedOrderError
    );
    expect(quote).not.toHaveBeenCalled();
    expect(cosigner.signedDigests).toHaveLength(signedBefore);
    expect(orderService.posted).toHaveLength(0);
    expect(metrics.emitted(Metric.QUOTE_E2E_LATENCY)).toBe(1);
  });

  type Refusal = typeof GasAdjustmentNotSupportedError | typeof ZeroInputAmountError | typeof OrderDeadlineTooFarError;

  // Sends an order the flow must refuse and checks that no cosigner was read, no quoter asked and nothing posted
  const expectRefusedBeforeCosigner = async (
    order: UnsignedV2DutchOrder | UnsignedV3DutchOrder,
    refusal: Refusal,
    bodyFields: Partial<HardQuoteRequestBody> = {}
  ): Promise<void> => {
    const { ctx, logger: requestLogger, metrics } = fakeContext();
    const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });
    const quoter = new MockQuoter(logger, 2, 1);
    const quote = jest.spyOn(quoter, 'quote');
    const cosignerFactory = jest.fn(cosigner.factory());
    const hardQuote = hardQuoteContainer({
      quoters: [quoter],
      orderServiceProvider: orderService,
      cosignerFactory,
      chainIdRpcMap: arbitrumRpcMap(),
    }).hardQuote;

    await expect(hardQuote.getHardQuote(ctx, { ...(await signedBody(order)), ...bodyFields })).rejects.toBeInstanceOf(
      refusal
    );
    expect(cosignerFactory).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
    expect(orderService.posted).toHaveLength(0);
    expect(requestLogger.atLevel('info')).toContainEqual(
      expect.objectContaining({ msg: 'Invalid order', fields: { reason: refusal.MESSAGE } })
    );
    expect(metrics.emitted(Metric.QUOTE_E2E_LATENCY)).toBe(1);
  };

  const zeroInput = { token: TOKEN_IN, startAmount: BigNumber.from(0), endAmount: BigNumber.from(0) };
  // An input that starts at zero and rises, which makes the order exact output
  const risingZeroInput = { token: TOKEN_IN, startAmount: BigNumber.from(0), endAmount: GET_ORDER_RAW_AMOUNT };
  const risingCurve = { relativeBlocks: [4], relativeAmounts: [BigInt(-4)] };

  it.each([
    [
      'a Dutch V3 order with a starting base fee',
      () => v3Order({ startingBaseFee: 1 }),
      GasAdjustmentNotSupportedError,
    ],
    [
      'a Dutch V3 order whose input adjusts with the base fee',
      () => v3Order({ inputAdjustmentPerGwei: 1 }),
      GasAdjustmentNotSupportedError,
    ],
    [
      'a Dutch V3 order with an output that adjusts with the base fee',
      () => v3Order({ outputAdjustmentPerGwei: 1 }),
      GasAdjustmentNotSupportedError,
    ],
    [
      'a Dutch V3 order whose second output alone adjusts with the base fee',
      () => v3Order({ secondOutputAdjustmentPerGwei: 1 }),
      GasAdjustmentNotSupportedError,
    ],
    [
      'a Dutch V3 order with a gas adjustment and a zero input as a gas adjustment',
      () => v3Order({ startingBaseFee: 1, inputStartAmount: 0 }),
      GasAdjustmentNotSupportedError,
    ],
    ['a Dutch V3 order whose input starts at zero', () => v3Order({ inputStartAmount: 0 }), ZeroInputAmountError],
    [
      'an exact output Dutch V3 order whose input starts at zero',
      () => v3Order({ inputStartAmount: 0, inputCurve: risingCurve }),
      ZeroInputAmountError,
    ],
    [
      'a Dutch V2 order whose input starts at zero',
      () => getOrder({ cosigner: cosignerWallet.address, input: zeroInput }),
      ZeroInputAmountError,
    ],
    [
      'an exact output Dutch V2 order whose input starts at zero',
      () => getOrder({ cosigner: cosignerWallet.address, input: risingZeroInput }),
      ZeroInputAmountError,
    ],
  ])('refuses %s before reading the cosigner, quoting or posting', async (_name, order, refusal) => {
    await expectRefusedBeforeCosigner(order(), refusal);
  });

  it('still cosigns and posts a Dutch V3 order with no gas adjustment and a non-zero input', async () => {
    const { ctx } = fakeContext();
    const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });
    const hardQuote = hardQuoteContainer({
      quoters: [new MockQuoter(logger, 1, 1)],
      orderServiceProvider: orderService,
      cosignerFactory: cosigner.factory(),
      chainIdRpcMap: arbitrumRpcMap(),
    }).hardQuote;

    const outcome = await hardQuote.getHardQuote(ctx, await signedBody(v3Order()));

    expect(outcome.kind).toEqual('posted');
    expect(orderService.posted).toHaveLength(1);
  });

  describe('order deadline too far ahead', () => {
    // The clock is pinned at the real time, so the limit is exact and every deadline is still in the future
    const NOW_MS = Date.now();
    const MAX_DEADLINE = Math.floor(NOW_MS / 1000) + HARD_QUOTE_MAX_DEADLINE_SECS;
    let dateNow: jest.SpyInstance;

    beforeEach(() => {
      dateNow = jest.spyOn(Date, 'now').mockReturnValue(NOW_MS);
    });
    afterEach(() => dateNow.mockRestore());

    const v2OrderWithDeadline = (deadline: number): UnsignedV2DutchOrder =>
      getOrder({ cosigner: cosignerWallet.address, deadline });
    const ordersWithDeadline: [string, (deadline: number) => UnsignedV2DutchOrder | UnsignedV3DutchOrder][] = [
      ['Dutch V2', v2OrderWithDeadline],
      ['Dutch V3', (deadline) => v3Order({ deadline })],
    ];

    it.each(ordersWithDeadline)(
      'refuses a %s order whose deadline is a second past the limit before reading the cosigner, quoting or posting',
      async (_name, order) => {
        await expectRefusedBeforeCosigner(order(MAX_DEADLINE + 1), OrderDeadlineTooFarError);
      }
    );

    it.each(ordersWithDeadline)('posts a %s order whose deadline is exactly at the limit', async (_name, order) => {
      const { ctx } = fakeContext();
      const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });
      const hardQuote = hardQuoteContainer({
        quoters: [new MockQuoter(logger, 1, 1)],
        orderServiceProvider: orderService,
        cosignerFactory: cosigner.factory(),
        chainIdRpcMap: arbitrumRpcMap(),
      }).hardQuote;

      const outcome = await hardQuote.getHardQuote(ctx, await signedBody(order(MAX_DEADLINE)));

      expect(outcome.kind).toEqual('posted');
      expect(orderService.posted).toHaveLength(1);
    });

    it.each([{ forceOpenOrder: true }, { allowNoQuote: true }])(
      'refuses an order sent with %o the same way',
      async (bodyFields) => {
        await expectRefusedBeforeCosigner(v2OrderWithDeadline(MAX_DEADLINE + 1), OrderDeadlineTooFarError, bodyFields);
      }
    );

    it('refuses a zero input order with a far deadline as a zero input', async () => {
      await expectRefusedBeforeCosigner(
        getOrder({ cosigner: cosignerWallet.address, input: zeroInput, deadline: MAX_DEADLINE + 1 }),
        ZeroInputAmountError
      );
    });

    it('answers a deadline further in the past than the limit as expired, not as too far ahead', async () => {
      const { ctx } = fakeContext();
      const orderService = new ScriptedOrderService({ statusCode: 201, data: { hash: '0xhash' } });
      const pastDeadline = Math.floor(NOW_MS / 1000) - HARD_QUOTE_MAX_DEADLINE_SECS - 1;

      await expect(
        flow(orderService).getHardQuote(ctx, await signedBody(v2OrderWithDeadline(pastDeadline)))
      ).rejects.toBeInstanceOf(OrderDeadlineExpired);
      expect(orderService.posted).toHaveLength(0);
    });
  });
});
