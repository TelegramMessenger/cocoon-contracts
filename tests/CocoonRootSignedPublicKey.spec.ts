import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract } from '@ton/sandbox';
import { Address, beginCell, Builder, Cell, Dictionary, Slice, toNano } from '@ton/core';
import { KeyPair, sign } from '@ton/crypto';
import { compile } from '@ton/blueprint';
import { findTransaction, flattenTransaction } from '@ton/test-utils';
import '@ton/test-utils';
import {
    COCOON_ROOT_STRUCT_VERSION,
    CocoonRoot,
    CocoonRootConfig,
    PublicKeyInfo,
    SIGNED_PUBLIC_KEY_TTL,
    SIGNED_PUBLIC_KEY_TTL_MARGIN,
    createEmptyVerifiedKeys,
    createPublicKeysDict,
    cocoonParamsToCell,
    upgradeCocoonRootConfig,
} from '../wrappers/CocoonRoot';
import { TestConstants, TestKeyPairs, createDefaultParams } from './helpers/fixtures';
import { rootV4Code } from './helpers/rootV4Code';

// root_add_public_key_signed: the key manager signs (op, query id, public key, key type, end time).
// The message can be copied from the blockchain, so the root contract must accept it only once.
// The root keeps every signed key in a second dictionary (signed public keys) until the end time of
// its message, and refuses a signed message while its key is there.
//
// The root has two counters. A proxy does not serve a client that knows a higher version, and the key
// manager adds a key every hour, so a new public key changes only the weak version: the runners read
// the data again, but nobody has to wait for the others.

const OP_ADD_PUBLIC_KEY_SIGNED = 0x9e0e1821;
const EXIT_CELL_UNDERFLOW = 9;

const T0 = 1_800_000_000;
const HOUR = 3600;
const DAY = 86400;

type SignedAdd = (sendExcessesTo: Address) => Cell;

// The Tolk root contract has no public keys
const describeFunc = process.env.USE_TOLK === 'true' ? describe.skip : describe;

const publicKey = (n: number) => Buffer.alloc(32, n);
const dictKey = (key: Buffer) => BigInt('0x' + key.toString('hex'));
const sorted = (keys: bigint[]) => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const keysOf = (dict: Dictionary<bigint, PublicKeyInfo>) => sorted([...dict.keys()]);
const keysFor = (...numbers: number[]) => sorted(numbers.map((n) => dictKey(publicKey(n))));

// Reads the data of the root contract as the runners do (RootContractConfig::load_from_state): a runner
// refuses the whole root config if any cell has something else than the expected fields.
function parseAsRunner(root: Cell) {
    const publicKeyInfo = {
        serialize: (_src: PublicKeyInfo, _builder: Builder) => {
            throw new Error('read only');
        },
        parse: (src: Slice) => {
            const info: PublicKeyInfo = { type: src.loadUint(8), expire_at: src.loadUint(32) };
            src.endParse();
            return info;
        },
    };

    const cs = root.beginParse();
    cs.loadAddress();
    cs.loadRef(); // hashes and proxies
    const structVersion = cs.loadRef().beginParse().loadUint(8);
    const version = cs.loadUint(32);
    const weakVersion = cs.loadUint(32);

    const keyManager = cs.loadRef().beginParse();
    const publicKeys = keyManager.loadDict(Dictionary.Keys.BigUint(256), publicKeyInfo);
    keyManager.loadUintBig(256);
    keyManager.loadUintBig(256);
    expect(keyManager.loadBit()).toBe(false);
    keyManager.loadBuffer(keyManager.loadUint(7));
    const signedPublicKeys = keyManager.loadDict(Dictionary.Keys.BigUint(256), publicKeyInfo);
    keyManager.endParse();

    const verifiedKeys = cs.loadRef().beginParse();
    const verifiedKeysDicts = [0, 1, 2].map(() => (verifiedKeys.loadBit() ? verifiedKeys.loadRef() : null));
    verifiedKeys.endParse();

    cs.endParse();
    return { structVersion, version, weakVersion, publicKeys, signedPublicKeys, verifiedKeysDicts };
}

describeFunc('CocoonRoot - public keys added with a signed message', () => {
    const keyManager: KeyPair = TestKeyPairs.PROXY_KEYPAIR;

    let code: Cell;
    let blockchain: Blockchain;
    let owner: SandboxContract<TreasuryContract>;
    let keyManagerWallet: SandboxContract<TreasuryContract>;
    let attacker: SandboxContract<TreasuryContract>;
    let cocoonRoot: SandboxContract<CocoonRoot>;

    // What the key manager sends. send_excesses_to is outside of the signed cell.
    function signedAdd(queryId: number, key: Buffer, expireAt: number, keyPair = keyManager, keyType = 1): SignedAdd {
        const signedPayload = beginCell()
            .storeUint(OP_ADD_PUBLIC_KEY_SIGNED, 32)
            .storeUint(queryId, 64)
            .storeBuffer(key, 32)
            .storeUint(keyType, 8)
            .storeUint(expireAt, 32)
            .endCell();
        const signature = sign(signedPayload.hash(), keyPair.secretKey);

        return (sendExcessesTo) =>
            beginCell()
                .storeUint(OP_ADD_PUBLIC_KEY_SIGNED, 32)
                .storeUint(queryId, 64)
                .storeAddress(sendExcessesTo)
                .storeBuffer(signature)
                .storeRef(signedPayload)
                .endCell();
    }

    function rootConfig(structVersion: number): CocoonRootConfig {
        const dummyCode = beginCell().storeUint(1, 8).endCell();
        return {
            owner_address: owner.address,
            proxy_hashes: Dictionary.empty(),
            registered_proxies: Dictionary.empty(),
            last_proxy_seqno: 0,
            worker_hashes: Dictionary.empty(),
            model_hashes: Dictionary.empty(),
            version: 1,
            weak_version: 0,
            params: {
                ...createDefaultParams(),
                struct_version: structVersion,
                proxy_sc_code: dummyCode,
                worker_sc_code: dummyCode,
                client_sc_code: dummyCode,
            },
            public_keys: createPublicKeysDict(),
            key_manager_public_key: dictKey(keyManager.publicKey),
            key_manager_image_hash: 9n,
            key_manager_net_addr: { addr: 'localhost:14000' },
            signed_public_keys: createPublicKeysDict(),
            verified_keys: createEmptyVerifiedKeys(),
        };
    }

    async function deployRoot(config: CocoonRootConfig, rootCode: Cell) {
        cocoonRoot = blockchain.openContract(CocoonRoot.createFromConfig(config, rootCode));
        await cocoonRoot.sendDeploy(owner.getSender(), toNano('1'));
    }

    const exitCodeOf = (result: SendMessageResult) =>
        flattenTransaction(findTransaction(result.transactions, { to: cocoonRoot.address })!).exitCode;

    const send = async (from: SandboxContract<TreasuryContract>, message: SignedAdd) =>
        exitCodeOf(await from.send({ to: cocoonRoot.address, value: toNano('0.4'), body: message(from.address) }));

    const sendFromOwner = async (body: Cell) =>
        exitCodeOf(await owner.send({ to: cocoonRoot.address, value: toNano('0.4'), body }));

    // root_add_public_key: the owner sets the end time of any key in the list of valid keys
    async function ownerAdd(key: Buffer, expireAt: number, keyType = 1) {
        expect(await sendFromOwner(CocoonRoot.addPublicKeyMessage(key, keyType, expireAt))).toBe(0);
    }

    const getConfig = async () => (await cocoonRoot.getAllParams())!;
    // [version, weak version]
    const getVersions = async () => {
        const config = await getConfig();
        return [config.version, config.weak_version];
    };
    const getKeys = async () => (await getConfig()).public_keys;
    const getSignedKeys = async () => (await getConfig()).signed_public_keys;
    const getExpireAt = async (key: Buffer) => (await getKeys()).get(dictKey(key))?.expire_at;

    async function getData() {
        const state = (await blockchain.getContract(cocoonRoot.address)).accountState;
        if (state?.type !== 'active') {
            throw new Error('root contract is not active');
        }
        return state.state.data!;
    }

    const getDataHash = async () => (await getData()).hash().toString('hex');

    // The message is refused with this exit code and nothing in the contract changes
    async function expectRefused(message: SignedAdd, exitCode: number = TestConstants.ERROR_OLD_MESSAGE) {
        const before = await getDataHash();
        expect(await send(attacker, message)).toBe(exitCode);
        expect(await getDataHash()).toBe(before);
    }

    beforeAll(async () => {
        code = await compile('CocoonRoot');
    });

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        blockchain.now = T0;
        owner = await blockchain.treasury('owner');
        keyManagerWallet = await blockchain.treasury('keyManager');
        attacker = await blockchain.treasury('attacker');
        await deployRoot(rootConfig(COCOON_ROOT_STRUCT_VERSION), code);
    });

    it('accepts a signed message once', async () => {
        const message = signedAdd(1, publicKey(1), T0 + DAY);

        expect(await send(keyManagerWallet, message)).toBe(0);
        expect(await getVersions()).toEqual([1, 1]);
        expect(await getExpireAt(publicKey(1))).toBe(T0 + DAY);
        expect(await cocoonRoot.getPublicKeyIsValid(publicKey(1))).toBe(true);
        expect((await getSignedKeys()).get(dictKey(publicKey(1)))).toEqual({ type: 1, expire_at: T0 + DAY });

        await expectRefused(message);
        blockchain.now = T0 + DAY;
        await expectRefused(message);
        blockchain.now = T0 + DAY + 1;
        await expectRefused(message);
        expect(await getVersions()).toEqual([1, 1]);
    });

    it('accepts one new key per hour and refuses a repeat of any of them', async () => {
        const messages: SignedAdd[] = [];
        for (let hour = 0; hour < 24; hour++) {
            blockchain.now = T0 + hour * HOUR;
            const message = signedAdd(100 + hour, publicKey(hour + 1), blockchain.now + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);
            expect(await getVersions()).toEqual([1, 1 + hour]);
            messages.push(message);
        }

        expect((await getKeys()).size).toBe(24);
        expect((await getSignedKeys()).size).toBe(24);

        for (const message of messages) {
            await expectRefused(message);
        }
        expect(await getVersions()).toEqual([1, 24]);
    });

    it('accepts keys in any order of their end times', async () => {
        expect(await send(keyManagerWallet, signedAdd(1, publicKey(1), T0 + DAY))).toBe(0);
        expect(await send(keyManagerWallet, signedAdd(2, publicKey(2), T0 + DAY))).toBe(0);
        expect(await send(keyManagerWallet, signedAdd(3, publicKey(3), T0 + HOUR))).toBe(0);
        expect(await send(keyManagerWallet, signedAdd(4, publicKey(4), T0))).toBe(0);

        expect(keysOf(await getKeys())).toEqual(keysFor(1, 2, 3, 4));
        expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2, 3, 4));
        expect(await getVersions()).toEqual([1, 4]);
    });

    it('keeps a signed key exactly until its message is too old', async () => {
        const message = signedAdd(1, publicKey(1), T0 + DAY);
        expect(await send(keyManagerWallet, message)).toBe(0);

        // The last second of the message. Another add removes old keys, this one is not old yet
        blockchain.now = T0 + DAY;
        expect(await send(keyManagerWallet, signedAdd(2, publicKey(2), blockchain.now + DAY))).toBe(0);
        expect(keysOf(await getKeys())).toEqual(keysFor(1, 2));
        expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2));
        await expectRefused(message);

        // One second later the key is removed from both dictionaries, and the message is too old
        blockchain.now = T0 + DAY + 1;
        expect(await send(keyManagerWallet, signedAdd(3, publicKey(3), blockchain.now + DAY))).toBe(0);
        expect(keysOf(await getKeys())).toEqual(keysFor(2, 3));
        expect(keysOf(await getSignedKeys())).toEqual(keysFor(2, 3));
        await expectRefused(message);
        expect(await cocoonRoot.getPublicKeyIsValid(publicKey(1))).toBe(false);
    });

    it('accepts a new message for the same key only after the first one is too old', async () => {
        expect(await send(keyManagerWallet, signedAdd(1, publicKey(1), T0 + DAY))).toBe(0);

        blockchain.now = T0 + HOUR;
        const second = signedAdd(2, publicKey(1), T0 + 2 * DAY);
        await expectRefused(second);

        blockchain.now = T0 + DAY + 1;
        expect(await send(keyManagerWallet, second)).toBe(0);
        expect((await getSignedKeys()).get(dictKey(publicKey(1)))).toEqual({ type: 1, expire_at: T0 + 2 * DAY });
        await expectRefused(second);
    });

    describe('key that the owner changed', () => {
        let message: SignedAdd;

        beforeEach(async () => {
            message = signedAdd(1, publicKey(1), T0 + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);
        });

        it('is not made longer again while it is stored', async () => {
            await ownerAdd(publicKey(1), T0 + 60);
            expect(await getExpireAt(publicKey(1))).toBe(T0 + 60);
            expect((await getSignedKeys()).get(dictKey(publicKey(1)))?.expire_at).toBe(T0 + DAY);

            await expectRefused(message);
            expect(await getExpireAt(publicKey(1))).toBe(T0 + 60);
        });

        it('is not restored after it was removed (newer signed keys exist)', async () => {
            blockchain.now = T0 + HOUR;
            expect(await send(keyManagerWallet, signedAdd(2, publicKey(2), blockchain.now + DAY))).toBe(0);

            await ownerAdd(publicKey(1), blockchain.now + 60);
            blockchain.now = T0 + 2 * HOUR;
            expect(await send(keyManagerWallet, signedAdd(3, publicKey(3), blockchain.now + DAY))).toBe(0);
            expect(keysOf(await getKeys())).toEqual(keysFor(2, 3));
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2, 3));

            for (const now of [T0 + 2 * HOUR, T0 + 12 * HOUR, T0 + DAY, T0 + DAY + 1]) {
                blockchain.now = now;
                await expectRefused(message);
            }
            expect(await cocoonRoot.getPublicKeyIsValid(publicKey(1))).toBe(false);
        });

        it('is not restored after it was removed (it was the only signed key)', async () => {
            await ownerAdd(publicKey(1), T0 + 60);

            // Any later "add public key" removes the keys whose end time has passed
            blockchain.now = T0 + 120;
            await ownerAdd(publicKey(50), T0 + 130);
            blockchain.now = T0 + 240;
            await ownerAdd(publicKey(51), T0 + 250);

            expect(keysOf(await getKeys())).toEqual(keysFor(51));
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1));

            for (const now of [T0 + 240, T0 + 12 * HOUR, T0 + DAY, T0 + DAY + 1]) {
                blockchain.now = now;
                await expectRefused(message);
            }
            expect(await cocoonRoot.getPublicKeyIsValid(publicKey(1))).toBe(false);
        });

        it('is not made shorter again', async () => {
            await ownerAdd(publicKey(1), T0 + 10 * DAY);

            await expectRefused(message);
            expect(await getExpireAt(publicKey(1))).toBe(T0 + 10 * DAY);

            // The signed key is forgotten after its end time, the key of the owner stays
            blockchain.now = T0 + DAY + 1;
            await ownerAdd(publicKey(50), blockchain.now + 60);
            expect(keysOf(await getKeys())).toEqual(keysFor(1, 50));
            expect((await getSignedKeys()).size).toBe(0);
            await expectRefused(message);
        });
    });

    describe('other messages', () => {
        beforeEach(async () => {
            expect(await send(keyManagerWallet, signedAdd(1, publicKey(1), T0 + DAY))).toBe(0);
        });

        it('refuses a message signed with another key', async () => {
            const message = signedAdd(2, publicKey(2), T0 + 2 * DAY, TestKeyPairs.WRONG_KEYPAIR);
            await expectRefused(message, TestConstants.ERROR_BAD_SIGNATURE);
        });

        it('refuses a message after its end time', async () => {
            blockchain.now = T0 + HOUR;
            const message = signedAdd(2, publicKey(2), blockchain.now + DAY);

            blockchain.now = T0 + HOUR + DAY + 1;
            await expectRefused(message);
        });

        it('accepts the first signed message for a key that the owner added', async () => {
            await ownerAdd(publicKey(2), T0 + 60);
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1));

            const message = signedAdd(2, publicKey(2), T0 + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);
            expect(await getExpireAt(publicKey(2))).toBe(T0 + DAY);
            await expectRefused(message);
        });

        it('refuses old messages of a key manager key that is set again', async () => {
            const other = TestKeyPairs.WRONG_KEYPAIR;
            const netAddr = { addr: 'localhost:14000' };
            const message = signedAdd(1, publicKey(1), T0 + DAY);
            const changeKeyManager = (key: Buffer) =>
                sendFromOwner(CocoonRoot.changeKeyManagerMessage(key, Buffer.alloc(32, 9), netAddr));

            expect(await changeKeyManager(other.publicKey)).toBe(0);
            await expectRefused(message, TestConstants.ERROR_BAD_SIGNATURE);
            blockchain.now = T0 + HOUR;
            expect(await send(keyManagerWallet, signedAdd(2, publicKey(2), blockchain.now + DAY, other))).toBe(0);

            expect(await changeKeyManager(keyManager.publicKey)).toBe(0);
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2));
            await expectRefused(message);
        });
    });

    describe('version and weak version', () => {
        const WEAK_VERSION = 7;
        const hash = (n: number) => Buffer.alloc(32, n);
        const otherCode = beginCell().storeUint(2, 8).endCell();

        beforeEach(async () => {
            await deployRoot(
                { ...rootConfig(COCOON_ROOT_STRUCT_VERSION), version: 3, weak_version: WEAK_VERSION },
                code,
            );
        });

        it('a new public key changes only the weak version', async () => {
            const message = signedAdd(1, publicKey(1), T0 + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);
            expect(await getVersions()).toEqual([3, WEAK_VERSION + 1]);

            await ownerAdd(publicKey(2), T0 + 60);
            expect(await getVersions()).toEqual([3, WEAK_VERSION + 2]);

            // the owner changes the end time of a stored key
            await ownerAdd(publicKey(1), T0 + 60);
            expect(await getVersions()).toEqual([3, WEAK_VERSION + 3]);
        });

        it('a refused message changes neither of them', async () => {
            const message = signedAdd(1, publicKey(1), T0 + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);

            await expectRefused(message);
            await expectRefused(
                signedAdd(2, publicKey(2), T0 + DAY, TestKeyPairs.WRONG_KEYPAIR),
                TestConstants.ERROR_BAD_SIGNATURE,
            );
            await expectRefused(signedAdd(3, publicKey(3), T0 - 1));
            expect(await sendFromOwner(CocoonRoot.addPublicKeyMessage(publicKey(4), 1, T0 - 1))).toBe(
                TestConstants.ERROR_OLD_MESSAGE,
            );
            expect(await getVersions()).toEqual([3, WEAK_VERSION + 1]);
        });

        it('every other update changes only the version', async () => {
            const newOwner = await blockchain.treasury('newOwner');
            const updates: [string, Cell][] = [
                ['add worker type', CocoonRoot.addWorkerTypeMessage(hash(1))],
                ['delete worker type', CocoonRoot.delWorkerTypeMessage(hash(1))],
                ['add model type', CocoonRoot.addModelTypeMessage(hash(2))],
                ['delete model type', CocoonRoot.delModelTypeMessage(hash(2))],
                ['add proxy type', CocoonRoot.addProxyTypeMessage(hash(3))],
                ['delete proxy type', CocoonRoot.delProxyTypeMessage(hash(3))],
                ['register proxy', CocoonRoot.addProxyInfoMessage('127.0.0.1:1000 127.0.0.1:1001')],
                ['update proxy', CocoonRoot.updateProxyInfoMessage(1, '127.0.0.1:2000 127.0.0.1:2001')],
                ['unregister proxy', CocoonRoot.delProxyInfoMessage(1)],
                ['change price', CocoonRoot.changeFeesMessage(30n, 20n)],
                ['change params', CocoonRoot.changeParamsMessage(30n, 20n, 100, 200, toNano('2'), toNano('3'))],
                ['upgrade contracts', CocoonRoot.updateContractsMessage(otherCode, otherCode, otherCode)],
                ['reset', CocoonRoot.resetMessage()],
                [
                    'change key manager',
                    CocoonRoot.changeKeyManagerMessage(hash(4), hash(5), { addr: '127.0.0.1:14000' }),
                ],
                ['change owner', CocoonRoot.changeOwnerMessage(newOwner.address)],
            ];

            let version = 3;
            for (const [name, message] of updates) {
                expect([name, await sendFromOwner(message)]).toEqual([name, 0]);
                version += 1;
                expect([name, ...(await getVersions())]).toEqual([name, version, WEAK_VERSION]);
            }
        });

        it('an update of the code changes neither of them', async () => {
            expect(await sendFromOwner(CocoonRoot.updateCodeMessage(code))).toBe(0);
            expect(await getVersions()).toEqual([3, WEAK_VERSION]);
        });
    });

    describe('data of the root contract', () => {
        async function expectCurrentLayout(publicKeys: bigint[], signedPublicKeys: bigint[]) {
            const data = await getData();
            expect(data.refs.length).toBe(4);
            expect(data.bits.length).toBe(267 + 32 + 32); // owner address, version, weak version
            expect(data.refs[3].equals(createEmptyVerifiedKeys())).toBe(true);

            const parsed = parseAsRunner(data);
            expect(parsed.structVersion).toBe(COCOON_ROOT_STRUCT_VERSION);
            expect([parsed.version, parsed.weakVersion]).toEqual(await getVersions());
            expect(keysOf(parsed.publicKeys)).toEqual(publicKeys);
            expect(keysOf(parsed.signedPublicKeys)).toEqual(signedPublicKeys);
        }

        it('has the layout that the runners read, after every change of the keys', async () => {
            await expectCurrentLayout([], []);

            expect(await send(keyManagerWallet, signedAdd(1, publicKey(1), T0 + DAY))).toBe(0);
            await expectCurrentLayout(keysFor(1), keysFor(1));

            await ownerAdd(publicKey(2), T0 + 60);
            await expectCurrentLayout(keysFor(1, 2), keysFor(1));

            const newKeyManager = CocoonRoot.changeKeyManagerMessage(Buffer.alloc(32, 7), Buffer.alloc(32, 9), {
                addr: '127.0.0.1:14000',
            });
            expect(await sendFromOwner(newKeyManager)).toBe(0);
            await expectCurrentLayout(keysFor(1, 2), keysFor(1));

            blockchain.now = T0 + DAY + 1;
            await ownerAdd(publicKey(3), blockchain.now + 60);
            await expectCurrentLayout(keysFor(3), []);
        });

        it('keeps the cell with verified keys', async () => {
            const verifiedWorkerKeys = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.BitString(0));
            verifiedWorkerKeys.set(dictKey(publicKey(77)), beginCell().endCell().beginParse().loadBits(0));
            const verifiedKeys = beginCell().storeUint(0, 1).storeDict(verifiedWorkerKeys).storeUint(0, 1).endCell();

            await deployRoot(
                { ...rootConfig(COCOON_ROOT_STRUCT_VERSION), verified_keys: verifiedKeys, version: 5 },
                code,
            );

            expect(await send(keyManagerWallet, signedAdd(1, publicKey(1), T0 + DAY))).toBe(0);
            await ownerAdd(publicKey(2), T0 + 60);
            expect(await getVersions()).toEqual([5, 2]);

            expect((await getData()).refs[3].equals(verifiedKeys)).toBe(true);
            expect((await getConfig()).verified_keys.equals(verifiedKeys)).toBe(true);
            const dicts = parseAsRunner(await getData()).verifiedKeysDicts;
            expect(dicts.map((dict) => dict !== null)).toEqual([false, true, false]);
        });
    });

    describe('upgrade of a root contract with struct version 4', () => {
        const UPGRADE_TIME = T0 + 2 * HOUR;
        const SEEDED_EXPIRE_AT = UPGRADE_TIME + SIGNED_PUBLIC_KEY_TTL + SIGNED_PUBLIC_KEY_TTL_MARGIN;

        let untouched: SignedAdd; // key 1: stored as it was signed
        let shortened: SignedAdd; // key 2: the owner made it shorter, it is still stored
        let removed: SignedAdd; // key 3: the owner made it shorter, it is already removed

        beforeEach(async () => {
            await deployRoot(rootConfig(4), rootV4Code());

            untouched = signedAdd(1, publicKey(1), T0 + DAY);
            removed = signedAdd(3, publicKey(3), T0 + DAY);
            expect(await send(keyManagerWallet, untouched)).toBe(0);
            expect(await send(keyManagerWallet, removed)).toBe(0);
            await ownerAdd(publicKey(3), T0 + 60);

            blockchain.now = T0 + HOUR;
            shortened = signedAdd(2, publicKey(2), blockchain.now + DAY);
            expect(await send(keyManagerWallet, shortened)).toBe(0);

            blockchain.now = UPGRADE_TIME;
            await ownerAdd(publicKey(2), UPGRADE_TIME + 600);

            expect(keysOf(await getKeys())).toEqual(keysFor(1, 2));
            // The old root has one counter, every new key changes it
            expect(await getVersions()).toEqual([6, 0]);
        });

        async function upgrade(removedPublicKeys: bigint[]) {
            const oldConfig = await getConfig();
            expect(oldConfig.params.struct_version).toBe(4);

            const newConfig = upgradeCocoonRootConfig(oldConfig, blockchain.now!, removedPublicKeys);
            const data = CocoonRoot.createDataCell(newConfig);
            expect(await sendFromOwner(CocoonRoot.upgradeFullMessage(data, code))).toBe(0);
            return oldConfig;
        }

        it('is needed: the old root accepts the same message again', async () => {
            expect(await send(attacker, untouched)).toBe(0);
            expect(await send(attacker, removed)).toBe(0);
            expect(await getVersions()).toEqual([8, 0]);
            expect(await getExpireAt(publicKey(3))).toBe(T0 + DAY);
        });

        it('keeps the config and remembers the stored keys as signed', async () => {
            const oldConfig = await upgrade([dictKey(publicKey(3))]);

            const config = await getConfig();
            const expectedParams = { ...oldConfig.params, struct_version: COCOON_ROOT_STRUCT_VERSION };
            expect(cocoonParamsToCell(config.params).equals(cocoonParamsToCell(expectedParams))).toBe(true);
            expect(config.params.struct_version).toBe(COCOON_ROOT_STRUCT_VERSION);
            expect(config.version).toBe(oldConfig.version);
            expect(config.weak_version).toBe(0);
            expect(config.owner_address.equals(owner.address)).toBe(true);
            expect(config.key_manager_public_key).toBe(dictKey(keyManager.publicKey));
            expect(config.key_manager_image_hash).toBe(9n);
            expect(config.key_manager_net_addr).toEqual({ addr: 'localhost:14000' });
            expect(config.verified_keys.equals(createEmptyVerifiedKeys())).toBe(true);

            expect(keysOf(config.public_keys)).toEqual(keysFor(1, 2));
            expect(config.public_keys.get(dictKey(publicKey(1)))).toEqual({ type: 1, expire_at: T0 + DAY });
            expect(config.public_keys.get(dictKey(publicKey(2)))).toEqual({ type: 1, expire_at: UPGRADE_TIME + 600 });

            expect(keysOf(config.signed_public_keys)).toEqual(keysFor(1, 2, 3));
            for (const key of [1, 2, 3]) {
                expect(config.signed_public_keys.get(dictKey(publicKey(key)))?.expire_at).toBe(SEEDED_EXPIRE_AT);
            }

            const data = await getData();
            expect(data.refs.length).toBe(4);
            expect(keysOf(parseAsRunner(data).signedPublicKeys)).toEqual(keysFor(1, 2, 3));
            expect(await cocoonRoot.getPublicKeyIsValid(publicKey(1))).toBe(true);
            expect(await cocoonRoot.getPublicKeyIsValid(publicKey(3))).toBe(false);
        });

        it('refuses all messages that were signed before the upgrade', async () => {
            await upgrade([dictKey(publicKey(3))]);

            for (const now of [UPGRADE_TIME, UPGRADE_TIME + 601, T0 + DAY, T0 + DAY + HOUR, T0 + DAY + HOUR + 1]) {
                blockchain.now = now;
                await expectRefused(untouched);
                await expectRefused(shortened);
                await expectRefused(removed);
            }
            expect(await getVersions()).toEqual([6, 0]);
        });

        it('does not make a shortened key longer, also after it was removed', async () => {
            await upgrade([dictKey(publicKey(3))]);
            expect(await getExpireAt(publicKey(2))).toBe(UPGRADE_TIME + 600);

            blockchain.now = UPGRADE_TIME + 601;
            await ownerAdd(publicKey(50), blockchain.now + 60);
            expect(keysOf(await getKeys())).toEqual(keysFor(1, 50));

            await expectRefused(shortened);
            expect(await cocoonRoot.getPublicKeyIsValid(publicKey(2))).toBe(false);
        });

        it('accepts new keys of the key manager and forgets the old ones in time', async () => {
            await upgrade([dictKey(publicKey(3))]);

            blockchain.now = UPGRADE_TIME + HOUR;
            const message = signedAdd(4, publicKey(4), blockchain.now + DAY);
            expect(await send(keyManagerWallet, message)).toBe(0);
            expect(await getVersions()).toEqual([6, 1]);
            // Key 2 is removed: the end time, which the owner gave it, has passed
            expect(keysOf(await getKeys())).toEqual(keysFor(1, 4));
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2, 3, 4));
            await expectRefused(message);
            await expectRefused(shortened);

            blockchain.now = SEEDED_EXPIRE_AT + 1;
            expect(await send(keyManagerWallet, signedAdd(5, publicKey(5), blockchain.now + DAY))).toBe(0);
            expect(keysOf(await getKeys())).toEqual(keysFor(5));
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(5));
        });

        it('lets a removed key be added once more, if it was not named at the upgrade', async () => {
            await upgrade([]);
            expect(keysOf(await getSignedKeys())).toEqual(keysFor(1, 2));

            expect(await send(attacker, removed)).toBe(0);
            expect(await getExpireAt(publicKey(3))).toBe(T0 + DAY);
            await expectRefused(removed);
        });

        it('needs code and data together: the new code can not read the old data', async () => {
            expect(await sendFromOwner(CocoonRoot.updateCodeMessage(code))).toBe(0);

            const newData = CocoonRoot.createDataCell(rootConfig(COCOON_ROOT_STRUCT_VERSION));
            expect(await sendFromOwner(CocoonRoot.upgradeFullMessage(newData, code))).toBe(EXIT_CELL_UNDERFLOW);
            expect(await sendFromOwner(CocoonRoot.addWorkerTypeMessage(Buffer.alloc(32, 1)))).toBe(EXIT_CELL_UNDERFLOW);
        });
    });

    describe('upgradeCocoonRootConfig', () => {
        it('gives struct version 5 the signed keys and keeps its verified keys', () => {
            const verifiedKeys = beginCell().storeUint(0, 3).storeUint(1, 1).endCell();
            const config = rootConfig(5);
            config.verified_keys = verifiedKeys;
            config.public_keys.set(dictKey(publicKey(1)), { type: 1, expire_at: T0 + 10 * DAY });
            config.public_keys.set(dictKey(publicKey(2)), { type: 2, expire_at: T0 + 60 });

            const upgraded = upgradeCocoonRootConfig(config, T0);
            expect(upgraded.params.struct_version).toBe(COCOON_ROOT_STRUCT_VERSION);
            expect([upgraded.version, upgraded.weak_version]).toEqual([config.version, 0]);
            expect(upgraded.verified_keys.equals(verifiedKeys)).toBe(true);
            expect(keysOf(upgraded.public_keys)).toEqual(keysFor(1, 2));
            expect(upgraded.signed_public_keys.get(dictKey(publicKey(1)))).toEqual({
                type: 1,
                expire_at: T0 + 10 * DAY,
            });
            expect(upgraded.signed_public_keys.get(dictKey(publicKey(2)))).toEqual({
                type: 2,
                expire_at: T0 + SIGNED_PUBLIC_KEY_TTL + SIGNED_PUBLIC_KEY_TTL_MARGIN,
            });
            expect(config.params.struct_version).toBe(5);
        });

        it('does not change a config with the current struct version', () => {
            const config = rootConfig(COCOON_ROOT_STRUCT_VERSION);
            config.public_keys.set(dictKey(publicKey(1)), { type: 1, expire_at: T0 + DAY });

            expect(upgradeCocoonRootConfig(config, T0)).toBe(config);
            expect(config.signed_public_keys.size).toBe(0);
            expect(() => upgradeCocoonRootConfig(config, T0, [dictKey(publicKey(3))])).toThrow();
        });

        it('refuses an unknown struct version', () => {
            expect(() => upgradeCocoonRootConfig(rootConfig(COCOON_ROOT_STRUCT_VERSION + 1), T0)).toThrow();
        });
    });
});
