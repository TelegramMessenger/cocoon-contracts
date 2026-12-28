import { toNano, Dictionary } from '@ton/core';
import {
    COCOON_ROOT_STRUCT_VERSION,
    CocoonRoot,
    CocoonParams,
    CocoonRootConfig,
    createEmptyVerifiedKeys,
    createPublicKeysDict,
} from '../wrappers/CocoonRoot';
import { CocoonWorker } from '../wrappers/CocoonWorker';
import { CocoonClient } from '../wrappers/CocoonClient';
import { CocoonProxy } from '../wrappers/CocoonProxy';
import { compile, NetworkProvider, UIProvider } from '@ton/blueprint';
import { assert, promptUserFriendlyAddress } from '../wrappers/ui-utils';

async function unBase64OrHexHash(s: string, ui: UIProvider) {
    const base64Decoded = Buffer.from(s, 'base64');
    if (base64Decoded.length != 32) {
        const hexDecoded = Buffer.from(s, 'hex');
        assert(hexDecoded.length == 32, 'hash has to be 32 bytes long', ui);
        return hexDecoded;
    }
    return base64Decoded;
}

export async function run(provider: NetworkProvider) {
    const isTestnet = provider.network() !== 'mainnet';
    const ui = provider.ui();

    const workerCode = await compile('CocoonWorker');
    const clientCode = await compile('CocoonClient');
    const proxyCode = await compile('CocoonProxy');

    const adminAddress = await promptUserFriendlyAddress("Enter the address of the owner (admin):", ui, isTestnet);
    const ownerAddress = adminAddress.address;
    const uniqueId : number = 17;
    const isTest : boolean = true;
    const pricePerToken : bigint = BigInt(2);
    const workerFeePerToken : bigint = BigInt(1);
    const proxyDelayBeforeClose : number = 86400;
    const clientDelayBeforeClose : number = 86400;
    const minProxyStake : bigint = toNano(1.0);
    const minClientStake : bigint = toNano(1.0);

    const keyManagerPublicKey = await unBase64OrHexHash(
        await ui.input('Enter the key manager public key (hex or base64):'), ui);
    const keyManagerImageHash = await unBase64OrHexHash(
        await ui.input('Enter the key manager image hash (hex or base64):'), ui);
    const keyManagerNetAddr = await ui.input('Enter the key manager network address (host:port):');

    const params : CocoonParams = {
      struct_version: COCOON_ROOT_STRUCT_VERSION,
      params_version: 0,
      unique_id: uniqueId,
      is_test: isTest,
      price_per_token: pricePerToken,
      worker_fee_per_token: workerFeePerToken,
      prompt_tokens_price_multiplier: 10000,
      cached_tokens_price_multiplier: 10000,
      completion_tokens_price_multiplier: 10000,
      reasoning_tokens_price_multiplier: 10000,
      proxy_delay_before_close : proxyDelayBeforeClose,
      client_delay_before_close: clientDelayBeforeClose,
      min_proxy_stake: minProxyStake,
      min_client_stake: minClientStake,
      proxy_sc_code: proxyCode,
      worker_sc_code: workerCode,
      client_sc_code: clientCode
    };

    const conf : CocoonRootConfig = {
      owner_address: ownerAddress,
      proxy_hashes: Dictionary.empty(null, null),
      registered_proxies: Dictionary.empty(null, null),
      last_proxy_seqno: 0,
      worker_hashes: Dictionary.empty(null, null),
      model_hashes: Dictionary.empty(null, null),
      version: 0,
      weak_version: 0,
      params: params,
      public_keys: createPublicKeysDict(),
      key_manager_public_key: BigInt('0x' + keyManagerPublicKey.toString('hex')),
      key_manager_image_hash: BigInt('0x' + keyManagerImageHash.toString('hex')),
      key_manager_net_addr: { addr: keyManagerNetAddr },
      signed_public_keys: createPublicKeysDict(),
      verified_keys: createEmptyVerifiedKeys()
    };

    const cocoonRoot = provider.open(CocoonRoot.createFromConfig(conf, await compile('CocoonRoot')));

    await cocoonRoot.sendDeploy(provider.sender(), toNano('0.05'));

    await provider.waitForDeploy(cocoonRoot.address);

    // run methods on `cocoonRoot`
}
