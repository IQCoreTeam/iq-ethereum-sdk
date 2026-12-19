import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Interface, ZeroAddress, type Provider, type Signer, type TransactionRequest } from "ethers";
import { CODEIN_ABI, NETWORKS } from "../src/contract";
import { setNetwork } from "../src/sdk/utils/provider";
import {
  getBasicFee,
  getLinkedListFee,
  getTableCreationFee,
  resolveCodeInFee,
  getEffectiveTableCreationFee,
  clearFeeCache,
} from "../src/sdk/utils/fees";

const iface = new Interface(CODEIN_ABI);

interface MockFeeConfig {
  basicFee: bigint;
  linkedListFee: bigint;
  tableCreationFee: bigint;
  rootOverride?: { fee: bigint; isSet: boolean };
}

function createMockFeeProvider(config: MockFeeConfig) {
  let callCount = 0;
  const targets: string[] = [];

  const provider = {
    async call(tx: TransactionRequest): Promise<string> {
      callCount++;
      if (typeof tx.to === "string") targets.push(tx.to);

      const data = typeof tx.data === "string" ? tx.data : "";
      const parsed = iface.parseTransaction({ data });
      assert.ok(parsed, `Unexpected eth_call calldata: ${data}`);

      switch (parsed.name) {
        case "basicFee":
          return iface.encodeFunctionResult("basicFee", [config.basicFee]);
        case "linkedListFee":
          return iface.encodeFunctionResult("linkedListFee", [config.linkedListFee]);
        case "tableCreationFee":
          return iface.encodeFunctionResult("tableCreationFee", [config.tableCreationFee]);
        case "getDbRoot": {
          const override = config.rootOverride ?? { fee: 0n, isSet: false };
          return iface.encodeFunctionResult("getDbRoot", [[
            ZeroAddress,
            [],
            [],
            [],
            [],
            [],
            [],
            true,
            override.fee,
            override.isSet,
          ]]);
        }
        default:
          throw new Error(`Unexpected contract call in mock provider: ${parsed.name}`);
      }
    },
  } as unknown as Provider;

  return {
    provider,
    getCallCount: () => callCount,
    getTargets: () => [...targets],
  };
}

// Real mainnet fee schedules for Robinhood (chain 4663) and BSC (chain 56),
// which share the exact same deterministic contract address.
const ROBINHOOD_FEES: MockFeeConfig = {
  basicFee: 120_000_000_000_000n,         // 0.00012 ETH
  linkedListFee: 360_000_000_000_000n,    // 0.00036 ETH
  tableCreationFee: 360_000_000_000_000n, // 0.00036 ETH
};

const BSC_FEES: MockFeeConfig = {
  basicFee: 500_000_000_000_000n,          // 0.0005 BNB
  linkedListFee: 1_500_000_000_000_000n,   // 0.0015 BNB
  tableCreationFee: 1_500_000_000_000_000n, // 0.0015 BNB
};

describe("fee cache network isolation", () => {
  beforeEach(() => {
    clearFeeCache();
    setNetwork("sepolia");
  });

  it("robinhood -> bsc fetches fresh BSC fees despite shared contract address", async () => {
    assert.equal(
      NETWORKS.robinhood.contractAddress,
      NETWORKS.bsc.contractAddress,
      "precondition: robinhood and bsc share a deterministic contract address",
    );

    const rh = createMockFeeProvider({ ...ROBINHOOD_FEES });
    const bsc = createMockFeeProvider({ ...BSC_FEES });

    setNetwork("robinhood");
    assert.equal(await getBasicFee(rh.provider), ROBINHOOD_FEES.basicFee);
    assert.equal(await getLinkedListFee(rh.provider), ROBINHOOD_FEES.linkedListFee);
    assert.equal(await getTableCreationFee(rh.provider), ROBINHOOD_FEES.tableCreationFee);
    assert.equal(await resolveCodeInFee(rh.provider, ""), ROBINHOOD_FEES.basicFee);
    assert.equal(await resolveCodeInFee(rh.provider, "0xdeadbeef"), ROBINHOOD_FEES.linkedListFee);
    assert.equal(rh.getCallCount(), 3, "robinhood fees loaded once (3 getters)");

    // Switch to BSC (same contract address, 4.17x higher wei fees).
    setNetwork("bsc");
    assert.equal(await getBasicFee(bsc.provider), BSC_FEES.basicFee);
    assert.equal(await getLinkedListFee(bsc.provider), BSC_FEES.linkedListFee);
    assert.equal(await getTableCreationFee(bsc.provider), BSC_FEES.tableCreationFee);
    assert.equal(await resolveCodeInFee(bsc.provider, ""), BSC_FEES.basicFee);
    assert.equal(await resolveCodeInFee(bsc.provider, "0xdeadbeef"), BSC_FEES.linkedListFee);
    assert.equal(bsc.getCallCount(), 3, "bsc fees fetched fresh instead of using stale robinhood cache");

    // Switching back reuses each network's cached entry without extra RPC calls.
    setNetwork("robinhood");
    assert.equal(await getBasicFee(rh.provider), ROBINHOOD_FEES.basicFee);
    assert.equal(rh.getCallCount(), 3);

    setNetwork("bsc");
    assert.equal(await getBasicFee(bsc.provider), BSC_FEES.basicFee);
    assert.equal(bsc.getCallCount(), 3);
  });

  it("bsc -> robinhood does not return stale 4.17x higher BSC wei fees", async () => {
    const bsc = createMockFeeProvider({ ...BSC_FEES });
    const rh = createMockFeeProvider({ ...ROBINHOOD_FEES });

    setNetwork("bsc");
    assert.equal(await resolveCodeInFee(bsc.provider, ""), BSC_FEES.basicFee);
    assert.equal(await resolveCodeInFee(bsc.provider, "0xabc"), BSC_FEES.linkedListFee);
    assert.equal(bsc.getCallCount(), 3);

    setNetwork("robinhood");
    const rhSigner = { provider: rh.provider } as unknown as Signer;
    assert.equal(await resolveCodeInFee(rhSigner, ""), ROBINHOOD_FEES.basicFee);
    assert.equal(await resolveCodeInFee(rhSigner, "0xabc"), ROBINHOOD_FEES.linkedListFee);
    assert.equal(
      await getEffectiveTableCreationFee(rhSigner, "iq6900-codein-feed-v1"),
      ROBINHOOD_FEES.tableCreationFee,
    );
    // 1 getDbRoot call + 3 fee getter calls
    assert.equal(rh.getCallCount(), 4);
  });

  it("clearFeeCache invalidates cached entries across all networks", async () => {
    const rhConfig: MockFeeConfig = { ...ROBINHOOD_FEES };
    const bscConfig: MockFeeConfig = { ...BSC_FEES };
    const rh = createMockFeeProvider(rhConfig);
    const bsc = createMockFeeProvider(bscConfig);

    setNetwork("robinhood");
    assert.equal(await getBasicFee(rh.provider), 120_000_000_000_000n);
    setNetwork("bsc");
    assert.equal(await getBasicFee(bsc.provider), 500_000_000_000_000n);

    // Simulate owner setFees update on both chains.
    rhConfig.basicFee = 200_000_000_000_000n;
    bscConfig.basicFee = 750_000_000_000_000n;

    // Still cached before clearFeeCache().
    setNetwork("robinhood");
    assert.equal(await getBasicFee(rh.provider), 120_000_000_000_000n);
    setNetwork("bsc");
    assert.equal(await getBasicFee(bsc.provider), 500_000_000_000_000n);

    // Clearing invalidates both networks.
    clearFeeCache();

    setNetwork("robinhood");
    assert.equal(await getBasicFee(rh.provider), 200_000_000_000_000n);
    assert.equal(rh.getCallCount(), 6);

    setNetwork("bsc");
    assert.equal(await getBasicFee(bsc.provider), 750_000_000_000_000n);
    assert.equal(bsc.getCallCount(), 6);
  });
});
