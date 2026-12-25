import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Cell, ExternalAddress, toNano } from '@ton/core';
import { KeyPair, sign } from '@ton/crypto';
import { compile } from '@ton/blueprint';
import { findTransaction, flattenTransaction } from '@ton/test-utils';
import '@ton/test-utils';
import { CocoonProxy } from '../wrappers/CocoonProxy';
import { CocoonWorker, OP_LAST_PAYOUT_SIGNED, OP_PAYOUT_SIGNED } from '../wrappers/CocoonWorker';
import { CocoonClient, OP_GRANT_REFUND_SIGNED } from '../wrappers/CocoonClient';
import { CocoonParams, cocoonParamsToCell } from '../wrappers/CocoonRoot';
import { TestConstants, TestKeyPairs, createDefaultParams } from './helpers/fixtures';

// send_excesses_to of a signed message is not covered by the proxy signature, so anybody can
// resend a signed refund / payout with an address of their choice. The address is only used
// one hop later, by the proxy, after the client / worker has already saved its new state.
// The proxy must still pay when this address cannot receive a message.

type AnyAddress = Address | ExternalAddress | null;

// FunC load_msg_addr accepts all three. The Tolk `address` type accepts only addr_std, so the
// Tolk client / worker rejects the first two before any change and nothing reaches the proxy.
const USE_TOLK = process.env.USE_TOLK === 'true';

const BAD_ADDRESSES: [string, AnyAddress, boolean][] = [
    ['addr_none', null, !USE_TOLK],
    ['addr_extern', new ExternalAddress(0xabcdn, 16), !USE_TOLK],
    ['addr_std in a workchain that does not exist', new Address(5, Buffer.alloc(32, 0xab)), true],
];

describe('Bad send_excesses_to in signed messages', () => {
    const PRICE_PER_TOKEN = toNano('0.00001');
    const WORKER_FEE_PER_TOKEN = toNano('0.000009');
    const CLIENT_DEPOSIT = toNano('50');

    let proxyCode: Cell;
    let workerCode: Cell;
    let clientCode: Cell;
    let paramsWithCodes: Cell;
    let paramsWithoutCodes: Cell;
    let minClientStake: bigint;

    const proxyKeyPair: KeyPair = TestKeyPairs.PROXY_KEYPAIR;
    const proxyPublicKey = BigInt('0x' + proxyKeyPair.publicKey.toString('hex'));

    let blockchain: Blockchain;
    let proxyOwner: SandboxContract<TreasuryContract>;
    let workerOwner: SandboxContract<TreasuryContract>;
    let clientOwner: SandboxContract<TreasuryContract>;
    let root: SandboxContract<TreasuryContract>;
    let attacker: SandboxContract<TreasuryContract>;

    let cocoonProxy: SandboxContract<CocoonProxy>;
    let cocoonWorker: SandboxContract<CocoonWorker>;
    let cocoonClient: SandboxContract<CocoonClient>;

    beforeAll(async () => {
        proxyCode = await compile('CocoonProxy');
        workerCode = await compile('CocoonWorker');
        clientCode = await compile('CocoonClient');

        const params: CocoonParams = {
            ...createDefaultParams(),
            price_per_token: PRICE_PER_TOKEN,
            worker_fee_per_token: WORKER_FEE_PER_TOKEN,
            worker_sc_code: workerCode,
            client_sc_code: clientCode,
        };
        minClientStake = params.min_client_stake;
        paramsWithCodes = cocoonParamsToCell(params);
        paramsWithoutCodes = cocoonParamsToCell({
            ...params,
            proxy_sc_code: null,
            worker_sc_code: null,
            client_sc_code: null,
        });
    });

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        proxyOwner = await blockchain.treasury('proxyOwner');
        workerOwner = await blockchain.treasury('workerOwner');
        clientOwner = await blockchain.treasury('clientOwner');
        root = await blockchain.treasury('root');
        attacker = await blockchain.treasury('attacker');

        cocoonProxy = blockchain.openContract(
            CocoonProxy.createFromConfig(
                {
                    ownerAddress: proxyOwner.address,
                    proxyPublicKey,
                    rootAddress: root.address,
                    state: TestConstants.STATE_NORMAL,
                    balance: 0n,
                    stake: toNano('10'),
                    unlockTs: 0,
                    params: paramsWithCodes,
                },
                proxyCode,
            ),
        );
        await cocoonProxy.sendDeploy(proxyOwner.getSender(), toNano('11'));

        cocoonWorker = blockchain.openContract(
            CocoonWorker.createFromConfig(
                {
                    ownerAddress: workerOwner.address,
                    proxyAddress: cocoonProxy.address,
                    proxyPublicKey,
                    state: TestConstants.STATE_NORMAL,
                    tokens: 0n,
                    params: paramsWithoutCodes,
                },
                workerCode,
            ),
        );
        await cocoonWorker.sendDeploy(workerOwner.getSender(), toNano('2'));

        cocoonClient = blockchain.openContract(
            CocoonClient.createFromConfig(
                {
                    ownerAddress: clientOwner.address,
                    proxyAddress: cocoonProxy.address,
                    proxyPublicKey,
                    state: TestConstants.STATE_NORMAL,
                    balance: 0n,
                    stake: minClientStake,
                    tokensUsed: 0n,
                    unlockTs: 0,
                    secretHash: 0n,
                    params: paramsWithoutCodes,
                },
                clientCode,
            ),
        );
        await cocoonClient.sendDeploy(clientOwner.getSender(), toNano('2'));

        // The deposit is forwarded to the proxy, which pays refunds and payouts from it
        await cocoonClient.sendExtTopUp(
            clientOwner.getSender(),
            CLIENT_DEPOSIT + toNano('1'),
            CLIENT_DEPOSIT,
            clientOwner.address,
        );
        expect((await cocoonClient.getData()).balance).toBe(CLIENT_DEPOSIT);
    });

    // A message signed by the proxy key; send_excesses_to is outside of the signed cell
    function signedBody(op: number, queryId: number, tokens: bigint, target: Address, sendExcessesTo: AnyAddress) {
        const signedPayload = beginCell()
            .storeUint(op, 32)
            .storeUint(queryId, 64)
            .storeUint(tokens, 64)
            .storeAddress(target)
            .endCell();

        return beginCell()
            .storeUint(op, 32)
            .storeUint(queryId, 64)
            .storeAddress(sendExcessesTo)
            .storeBuffer(sign(signedPayload.hash(), proxyKeyPair.secretKey))
            .storeRef(signedPayload)
            .endCell();
    }

    // true if the client / worker accepted the message and passed the request on to the proxy.
    // In that case the proxy must have processed it completely and sent exactly one message: the payment.
    function expectProxyPaidIfForwarded(result: SendMessageResult, firstHop: Address, payTo: Address, coins: bigint) {
        const firstHopTx = findTransaction(result.transactions, { from: attacker.address, to: firstHop });
        expect(firstHopTx).toBeDefined();
        if (!flattenTransaction(firstHopTx!).success) {
            return false;
        }

        const proxyTx = findTransaction(result.transactions, { from: firstHop, to: cocoonProxy.address });
        expect(proxyTx).toBeDefined();
        expect(flattenTransaction(proxyTx!)).toMatchObject({
            exitCode: 0,
            actionResultCode: 0,
            success: true,
            outMessagesCount: 1,
        });
        expect(result.transactions).toHaveTransaction({
            from: cocoonProxy.address,
            to: payTo,
            op: TestConstants.OP_PAYOUT,
            value: coins,
        });
        return true;
    }

    describe.each(BAD_ADDRESSES)('%s', (_name, badAddress, reachesProxy) => {
        it('client refund is paid', async () => {
            const tokensUsed = 1_000_000n;
            const refund = CLIENT_DEPOSIT - tokensUsed * PRICE_PER_TOKEN;

            const replayed = await attacker.send({
                to: cocoonClient.address,
                value: toNano('0.5'),
                body: signedBody(OP_GRANT_REFUND_SIGNED, 1, tokensUsed, cocoonClient.address, badAddress),
            });

            const forwarded = expectProxyPaidIfForwarded(replayed, cocoonClient.address, clientOwner.address, refund);
            expect(forwarded).toBe(reachesProxy);

            if (!forwarded) {
                // Rejected before any change: the same signed message with a good address still works
                expect(await cocoonClient.getData()).toMatchObject({
                    state: TestConstants.STATE_NORMAL,
                    balance: CLIENT_DEPOSIT,
                });

                const genuine = await proxyOwner.send({
                    to: cocoonClient.address,
                    value: toNano('0.5'),
                    body: signedBody(OP_GRANT_REFUND_SIGNED, 1, tokensUsed, cocoonClient.address, proxyOwner.address),
                });
                expect(genuine.transactions).toHaveTransaction({
                    from: cocoonProxy.address,
                    to: clientOwner.address,
                    op: TestConstants.OP_PAYOUT,
                    value: refund,
                });
            }

            expect(await cocoonClient.getData()).toMatchObject({
                state: TestConstants.STATE_CLOSED,
                balance: 0n,
                tokensUsed,
            });
        });

        it.each([
            ['payout', OP_PAYOUT_SIGNED, TestConstants.STATE_NORMAL],
            ['last payout', OP_LAST_PAYOUT_SIGNED, TestConstants.STATE_CLOSED],
        ])('worker %s is paid', async (_kind, op, stateAfter) => {
            const tokens = 100_000n;
            const workerPart = tokens * WORKER_FEE_PER_TOKEN;
            const proxyPart = tokens * (PRICE_PER_TOKEN - WORKER_FEE_PER_TOKEN);

            const replayed = await attacker.send({
                to: cocoonWorker.address,
                value: toNano('0.5'),
                body: signedBody(op, 1, tokens, cocoonWorker.address, badAddress),
            });

            const forwarded = expectProxyPaidIfForwarded(
                replayed,
                cocoonWorker.address,
                workerOwner.address,
                workerPart,
            );
            expect(forwarded).toBe(reachesProxy);

            if (!forwarded) {
                // Rejected before any change: the same signed message with a good address still works
                expect(await cocoonWorker.getData()).toMatchObject({
                    state: TestConstants.STATE_NORMAL,
                    tokens: 0n,
                });

                const genuine = await proxyOwner.send({
                    to: cocoonWorker.address,
                    value: toNano('0.5'),
                    body: signedBody(op, 1, tokens, cocoonWorker.address, proxyOwner.address),
                });
                expect(genuine.transactions).toHaveTransaction({
                    from: cocoonProxy.address,
                    to: workerOwner.address,
                    op: TestConstants.OP_PAYOUT,
                    value: workerPart,
                });
            }

            expect(await cocoonWorker.getData()).toMatchObject({ state: stateAfter, tokens });
            expect((await cocoonProxy.getData()).balance).toBe(proxyPart);
        });
    });
});
