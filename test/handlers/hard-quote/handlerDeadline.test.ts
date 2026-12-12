import { UnsignedV2DutchOrder } from '@uniswap/uniswapx-sdk';
import { APIGatewayProxyEvent, APIGatewayProxyResult, Context } from 'aws-lambda';
import { default as Logger } from 'bunyan';
import { Wallet } from 'ethers';

import { ApiInjector } from '../../../lib/handlers/base/api-handler';
import {
  ContainerInjected,
  HardQuoteHandler,
  HardQuoteRequestBody,
  RequestInjected,
} from '../../../lib/handlers/hard-quote';
import { MockQuoter, Quoter } from '../../../lib/quoters';
import { fakeContext, FakeCosigner, hardQuoteContainer } from '../../fakes';
import { getOrder } from '../../fixtures/hard-quote';

const REQUEST_ID = 'a83f397c-8ef4-4801-a9b7-6e79155049f6';
const CHAIN_ID = 1;

const logger = Logger.createLogger({ name: 'test' });
logger.level(Logger.FATAL);

describe('Hard quote handler - order deadline validation', () => {
  const swapperWallet = Wallet.createRandom();
  const cosignerWallet = Wallet.createRandom();

  const cosigner = new FakeCosigner(cosignerWallet);

  const fakes = fakeContext('test');

  const requestInjectedMock: Promise<RequestInjected> = new Promise(
    (resolve) =>
      resolve({
        log: logger,
        requestId: 'test',
        ctx: fakes.ctx,
      }) as unknown as RequestInjected
  );

  const injectorPromiseMock = (
    quoters: Quoter[]
  ): Promise<ApiInjector<ContainerInjected, RequestInjected, HardQuoteRequestBody, void>> =>
    new Promise((resolve) =>
      resolve({
        getContainerInjected: () => hardQuoteContainer({ quoters, cosignerFactory: cosigner.factory() }),
        getRequestInjected: () => requestInjectedMock,
      } as unknown as ApiInjector<ContainerInjected, RequestInjected, HardQuoteRequestBody, void>)
    );

  const getHandler = (quoters: Quoter[]) => new HardQuoteHandler('quote', injectorPromiseMock(quoters));

  const getEvent = (request: HardQuoteRequestBody): APIGatewayProxyEvent =>
    ({
      body: JSON.stringify(request),
    } as APIGatewayProxyEvent);

  const getRequest = async (order: UnsignedV2DutchOrder): Promise<HardQuoteRequestBody> => {
    const { types, domain, values } = order.permitData();
    const sig = await swapperWallet._signTypedData(domain, types, values);
    return {
      requestId: REQUEST_ID,
      tokenInChainId: CHAIN_ID,
      tokenOutChainId: CHAIN_ID,
      encodedInnerOrder: order.serialize(),
      innerSig: sig,
    } as HardQuoteRequestBody;
  };

  afterEach(() => {
    jest.clearAllMocks();
  });

  // Regression test for EXE-28: a deadline that is too close (or already in the
  // past) for the decay window to complete must return a final, non-retryable
  // 400 rather than an unhandled 5xx that prompts the customer to retry.
  it('returns a 400 (not a retryable 5xx) when the deadline is too close for the decay window - RFQ path', async () => {
    const quoters = [new MockQuoter(logger, 1, 1)];
    const now = Math.floor(Date.now() / 1000);
    // On mainnet the decay window ends ~84s after now (decayStartTime now+24,
    // decayEndTime +60), so a deadline a few seconds out can never fit it.
    const request = await getRequest(getOrder({ cosigner: cosignerWallet.address, deadline: now + 5 }));

    const response: APIGatewayProxyResult = await getHandler(quoters).handler(getEvent(request), {} as Context);

    expect(response.statusCode).toEqual(400);
    const error = JSON.parse(response.body);
    expect(error.errorCode).toEqual('VALIDATION_ERROR');
    expect(error.detail).toContain('deadline');
  });

  it('returns a 400 when the deadline is too close - open order (no quote) path', async () => {
    const now = Math.floor(Date.now() / 1000);
    const request = await getRequest(getOrder({ cosigner: cosignerWallet.address, deadline: now + 5 }));

    // No quoters -> open order path with allowNoQuote so we reach default cosigner data.
    const response: APIGatewayProxyResult = await getHandler([]).handler(
      getEvent({ ...request, allowNoQuote: true }),
      {} as Context
    );

    expect(response.statusCode).toEqual(400);
    const error = JSON.parse(response.body);
    expect(error.errorCode).toEqual('VALIDATION_ERROR');
    expect(error.detail).toContain('deadline');
  });

  it('still succeeds when the deadline comfortably exceeds the decay window', async () => {
    const quoters = [new MockQuoter(logger, 1, 1)];
    const request = await getRequest(
      getOrder({ cosigner: cosignerWallet.address, deadline: Math.floor(Date.now() / 1000) + 300 })
    );

    const response: APIGatewayProxyResult = await getHandler(quoters).handler(getEvent(request), {} as Context);

    expect(response.statusCode).toEqual(200);
  });

  it.each([{}, { forceOpenOrder: true }])(
    'answers 400 VALIDATION_ERROR when the deadline is more than ten minutes ahead, sent with %o',
    async (bodyFields) => {
      const elevenMinutesAhead = Math.floor(Date.now() / 1000) + 660;
      const request = await getRequest(getOrder({ cosigner: cosignerWallet.address, deadline: elevenMinutesAhead }));

      const response: APIGatewayProxyResult = await getHandler([new MockQuoter(logger, 1, 1)]).handler(
        getEvent({ ...request, ...bodyFields }),
        {} as Context
      );

      expect(response.statusCode).toEqual(400);
      expect(JSON.parse(response.body)).toEqual({
        errorCode: 'VALIDATION_ERROR',
        detail:
          'Order deadline is too far in the future. A hard quote accepts a deadline at most 600 seconds from now.',
        id: 'test',
      });
    }
  );
});
