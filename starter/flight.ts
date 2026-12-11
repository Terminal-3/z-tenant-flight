/**
 * Run z-tenant-flight on your own T3N tenant, on top of the Terminal 3 Get Started setup.
 *
 *   npm run flight -- setup [--with-scanner]    register the contract, create its maps, seal the Duffel key
 *   npm run flight save-traveller [file.json]   save your traveller record (default ../examples/traveller.json)
 *   npm run flight grant                        let your org agent call search-offers and book-offer
 *   npm run flight fund-agent [credits]         top up your agent from your own balance (default 300 credits)
 *   npm run flight search LHR JFK 2026-12-15    search as the agent
 *   npm run flight book <offer_id> <passenger_id> <amount> <currency> [scanner_request_id]
 *
 * Keys come from .env (git-ignored) or the environment and are never printed.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  T3nClient,
  TenantClient,
  setEnvironment,
  loadWasmComponent,
  resolveTrustAnchor,
  eth_get_address,
  metamask_sign,
  createEthAuthInput,
  getNodeUrl,
  getContractVersion,
  fanOutGrant,
  invoke,
  InvokeError,
  toBaseUnits,
  type BoundGrant,
} from "@terminal3/t3n-sdk";

const TAIL = "flight";
const VERSION = "0.7.2";
const WASM = new URL("../target/wasm32-wasip2/release/z_tenant_flight.wasm", import.meta.url);
const DUFFEL_HOST = "api.duffel.com";
const DEFAULT_AGENT_CREDITS = 300;

function need(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`${name} is not set. Add it to starter/.env (see .env.example); never paste it into a chat.`);
  return v;
}

async function signIn() {
  setEnvironment("testnet");
  const key = need("T3N_API_KEY");
  const address = eth_get_address(key);
  const t3n = new T3nClient({
    trustAnchor: await resolveTrustAnchor("testnet"),
    wasmComponent: await loadWasmComponent(),
    handlers: { EthSign: metamask_sign(address, undefined, key) },
  });
  await t3n.handshake();
  const tenantDid = (await t3n.authenticate(createEthAuthInput(address))).value;
  const tenant = new TenantClient({ t3n, baseUrl: getNodeUrl(), tenantDid });
  const contract = `z:${tenantDid.slice("did:t3n:".length)}:${TAIL}`;
  return { t3n, tenant, tenantDid, contract };
}

async function deployedVersion(contract: string): Promise<string | null> {
  try {
    return await getContractVersion(getNodeUrl(), contract);
  } catch {
    return null; // not registered yet
  }
}

/**
 * Write FLIGHT_CONTRACT_ID into .env as a single line: replace the first one (the empty line
 * .env.example ships with) and drop any others. Earlier starters appended a second line,
 * and the env loader takes the last one, so a stale id left below would win on the next run.
 */
function recordContractId(id: number) {
  if (!existsSync(".env")) return;
  const line = `FLIGHT_CONTRACT_ID=${id}`;
  let written = false;
  const lines = readFileSync(".env", "utf8")
    .split("\n")
    .flatMap((l) => (/^FLIGHT_CONTRACT_ID=/.test(l) ? (written ? [] : ((written = true), [line])) : [l]));
  if (!written) lines.splice(lines.length - (lines.at(-1) === "" ? 1 : 0), 0, line);
  writeFileSync(".env", lines.join("\n"));
}

async function updateMapPermissions() {
  const { tenant, contract } = await signIn();
  const deployed = await deployedVersion(contract);

  if (deployed !== VERSION) {
    throw new Error(`Expected deployed version ${VERSION}; found ${deployed ?? "not registered"}.`);
  }

  const id = Number(process.env.FLIGHT_CONTRACT_ID);
  if (id !== 1277) {
    throw new Error(`Expected FLIGHT_CONTRACT_ID=1277; found ${id || "missing"}. No map changes performed.`);
  }

  // Preflight the optional Private Doc Scanner migration before changing any ACLs.
  // The scanner stores its contract id in the tenant's config map.
  let scannerId: number | null = null;
  if ((await tenant.maps.getStatus("config")) !== "absent") {
    const storedScannerId = await tenant.maps.entryGet("config", "contract_id");
    if (storedScannerId !== null && storedScannerId !== undefined) {
      const parsedScannerId = Number(storedScannerId);
      if (!Number.isSafeInteger(parsedScannerId) || parsedScannerId <= 0) {
        throw new Error("The scanner config contains an invalid contract_id; no map permissions were changed.");
      }
      if ((await tenant.maps.getStatus("intake")) === "absent") {
        throw new Error("Scanner config exists but its intake map is missing; no map permissions were changed.");
      }
      scannerId = parsedScannerId;
    }
  }

  const acl = { readers: { only: [id] }, writers: { only: [id] } };
  await tenant.maps.update("secrets", acl);
  console.log(`Updated secrets map access for contract ${id}.`);

  await tenant.maps.update("travellers", acl);
  console.log(`Updated travellers map access for contract ${id}.`);

  if (scannerId !== null) {
    await tenant.maps.update("intake", { readers: { only: [scannerId, id] } });
    console.log(`Preserved scanner contract ${scannerId} and granted flight contract ${id} read access to intake.`);
  } else {
    console.log("No scanner contract id found; intake map was left unchanged.");
  }

  console.log("Map permissions updated. Duffel key was not rewritten.");
}

async function registerVersion() {
  const { tenant, contract } = await signIn();
  const deployed = await deployedVersion(contract);

  if (deployed !== "0.7.1") {
    throw new Error(
      `Expected deployed version 0.7.1 before registering ${VERSION}, found: ${deployed ?? "not registered"}. No registration performed.`,
    );
  }

  const recorded = Number(process.env.FLIGHT_CONTRACT_ID);
  if (!recorded) {
    throw new Error("FLIGHT_CONTRACT_ID is missing from starter/.env; refusing to register.");
  }

  if (!existsSync(WASM)) {
    throw new Error("Release WASM not found. Build the contract first.");
  }

  const result = await tenant.contracts.register({
    tail: TAIL,
    version: VERSION,
    wasm: readFileSync(WASM),
  });

  recordContractId(result.contract_id);
  console.log(`Registered ${contract} version ${VERSION}.`);
  console.log(`New contract ID: ${result.contract_id}`);
  console.log("The new contract ID has been recorded in starter/.env.");
  console.log("Map permissions have not yet been updated.");
}

async function createMap(tenant: TenantClient, tail: string, contractIds: number[]) {
  const acl = { readers: { only: contractIds }, writers: { only: contractIds } };
  try {
    await tenant.maps.create({ tail, visibility: "private", ...acl });
  } catch (err) {
    if (!/already.?exists/i.test(String((err as Error).message))) throw err;
    await tenant.maps.update(tail, acl);
  }
  console.log(`map ${tenant.canonicalName(tail)} → contract ${contractIds.join(", ")}`);
}

async function setup(withScanner: boolean) {
  const { tenant, contract } = await signIn();
  const deployed = await deployedVersion(contract);
  let id: number;
  if (deployed !== VERSION) {
    if (!existsSync(WASM)) throw new Error("Build the contract first: cargo build --release (from the repo root).");
    const result = await tenant.contracts.register({ tail: TAIL, version: VERSION, wasm: readFileSync(WASM) });
    id = result.contract_id;
    console.log(`registered ${contract} ${VERSION} as contract id ${id}`);
    recordContractId(id);
  } else {
    // Registering the same version again is refused, and T3N has no call that
    // returns an existing contract's id, so the map ACLs need the recorded one.
    const recorded = Number(process.env.FLIGHT_CONTRACT_ID);
    if (!recorded) {
      throw new Error(
        `${contract} ${VERSION} is already registered, but FLIGHT_CONTRACT_ID is not in starter/.env. ` +
          "Add the contract id printed by your first `npm run flight setup` (FLIGHT_CONTRACT_ID=<id>) and run setup again.",
      );
    }
    id = recorded;
    console.log(`${contract} ${VERSION} already registered (contract id ${id})`);
  }

  await createMap(tenant, "secrets", [id]);
  await createMap(tenant, "travellers", [id]);
  await tenant.maps.entrySet("secrets", "duffel_api_key", need("DUFFEL_API_KEY"));
  console.log("Duffel key sealed in secrets (not shown)");

  if (withScanner) {
    // The Private Doc Scanner records its own contract id in its config map.
    const scannerId = Number(await tenant.maps.entryGet("config", "contract_id"));
    if (!scannerId) {
      throw new Error(
        "No Private Doc Scanner vault found in this tenant: run its setup-vault first. If you already have a vault, " +
          "run `npx tsx scripts/setup-vault.ts --reregister` in the scanner's starter/ folder to record its contract id.",
      );
    }
    await tenant.maps.update("intake", { readers: { only: [scannerId, id] } });
    console.log(`scanner vault ${tenant.canonicalName("intake")} readable by contract ${id}`);
  }
}

async function saveTraveller(file: string) {
  const { t3n, contract } = await signIn();
  const out = await t3n.executeAndDecode({
    contract_id: contract,
    contract_version: VERSION,
    function_name: "save-traveller",
    input: JSON.parse(readFileSync(file, "utf8")),
  });
  console.log("save-traveller:", out);
  if (!file.includes("examples/")) {
    console.log(`Sealed. Now delete ${file} (rm ${file}) so no copy is left for an AI assistant to read.`);
  }
}

async function grant() {
  const { t3n, contract } = await signIn();
  const agentDid = need("AGENT_DID");
  // Remove this agent's previous grants for this flight contract first.
  // Grants for other contracts are preserved.
  await t3n.removeMemberDelegationGrants([
    { grantee: agentDid, contract_id: contract },
  ]);

  // Restore search only. Booking requires the customer's authenticated session.
  await t3n.updateMemberDelegation(
    fanOutGrant<BoundGrant>(
      { grantee: agentDid, contract_id: contract, scopes: [], allowed_hosts: [DUFFEL_HOST] },
      ["search-offers"],
    ),
  );
  console.log(`granted ${agentDid} → ${contract}: search-offers only (egress ${DUFFEL_HOST}); previous flight-contract grants removed`);
}

async function verifyGrants() {
  const { t3n, contract } = await signIn();
  const agentDid = need("AGENT_DID");

  // Read the authenticated member's delegation policy; do not modify it.
  const policy = await t3n.getMemberDelegation();

  const grants = policy.grants.filter(
    (grant) => grant.grantee === agentDid && grant.contract_id === contract,
  );

  console.log(`Agent: ${agentDid}`);
  console.log(`Flight contract: ${contract}`);
  console.log("Matching delegation grants:");

  if (grants.length === 0) {
    console.log("  NONE");
  } else {
    for (const grant of grants) {
      console.log(`  function: ${grant.function}`);
      console.log(`  allowed_hosts: ${(grant.allowed_hosts ?? []).join(", ") || "(none)"}`);
      console.log(`  scopes: ${JSON.stringify(grant.scopes)}`);
    }
  }

  const valid =
    grants.length === 1 &&
    grants[0].function === "search-offers" &&
    (grants[0].allowed_hosts ?? []).length === 1 &&
    grants[0].allowed_hosts?.[0] === DUFFEL_HOST;

  if (!valid) {
    throw new Error(
      "VERIFICATION FAILED: expected exactly one search-offers grant with Duffel-only egress.",
    );
  }

  console.log("VERIFICATION PASSED: search-offers only; Duffel-only egress.");
}

/**
 * A direct customer call needs its own contract-scoped egress permission.
 * A self-grant (grantee === tenantDid) authorizes the customer's own call;
 * it does not delegate booking to the agent.
 */
async function ensureCustomerBookingGrant(t3n: T3nClient, tenantDid: string, contract: string) {
  const current = await t3n.getMemberDelegation();
  const existing = current.grants.filter(
    (grant) => grant.grantee === tenantDid && grant.contract_id === contract,
  );

  const isExactGrant = (grant: (typeof existing)[number]) =>
    grant.function === "book-offer" &&
    (grant.allowed_hosts ?? []).length === 1 &&
    grant.allowed_hosts?.[0] === DUFFEL_HOST &&
    (grant.scopes ?? []).length === 0;

  if (existing.length === 1 && isExactGrant(existing[0])) {
    return;
  }

  // Do not silently replace another self-grant on this contract or widen its
  // egress. A maintainer must reconcile an unexpected existing policy first.
  if (existing.length > 0) {
    throw new Error(
      "An existing customer self-grant for this flight contract is not the exact book-offer/Duffel-only grant; refusing to overwrite it.",
    );
  }

  await t3n.updateMemberDelegation({
    grantee: tenantDid,
    contract_id: contract,
    functions: ["book-offer"],
    scopes: [],
    allowed_hosts: [DUFFEL_HOST],
  });

  const verified = await t3n.getMemberDelegation();
  const matching = verified.grants.filter(
    (grant) => grant.grantee === tenantDid && grant.contract_id === contract,
  );
  if (matching.length !== 1 || !isExactGrant(matching[0])) {
    throw new Error("Customer booking self-grant verification failed; booking was not attempted.");
  }
}

async function fundAgent(credits: number) {
  const { t3n } = await signIn();
  const agentDid = need("AGENT_DID");
  await t3n.fundAgent(agentDid, toBaseUnits(credits));
  console.log(`funded ${agentDid} with ${credits} credits from your own balance`);
}

async function asAgent(functionName: string, input: unknown) {
  const { tenantDid, contract } = await signIn();
  try {
    return await invoke({
      baseUrl: getNodeUrl(),
      apiKey: need("AGENT_API_KEY"),
      request: { contract_id: contract, contract_version: VERSION, function_name: functionName, pii_did: tenantDid, input },
    });
  } catch (err) {
    // invoke() drops the response body by design, so a 403 can't say why.
    if (err instanceof InvokeError && err.status === 403) {
      throw new Error(
        "The node refused the agent's call (HTTP 403). Usually either the agent is out of credit " +
          "(run `npm run flight fund-agent`) or it isn't granted this function (run `npm run flight grant`).",
      );
    }
    throw err;
  }
}

const [cmd, ...args] = process.argv.slice(2);
switch (cmd) {
  case "update-map-permissions":
    await updateMapPermissions();
    break;
  case "register-version":
    await registerVersion();
    break;
  case "setup":
    await setup(args.includes("--with-scanner"));
    break;
  case "save-traveller":
    await saveTraveller(args[0] ?? "../examples/traveller.json");
    break;
  case "grant":
    await grant();
    break;
  case "verify-grants":
    await verifyGrants();
    break;
  case "fund-agent": {
    const credits = args[0] === undefined ? DEFAULT_AGENT_CREDITS : Number(args[0]);
    if (!(credits > 0)) throw new Error("usage: fund-agent [credits], e.g. fund-agent 300");
    await fundAgent(credits);
    break;
  }
  case "search": {
    const [origin, destination, departure_date] = args;
    if (!departure_date) throw new Error("usage: search <ORIGIN> <DESTINATION> <YYYY-MM-DD>");
    const out = await asAgent("search-offers", { origin, destination, departure_date, cabin_class: "economy", adult_count: 1 });
    console.log(JSON.stringify(out, null, 2));
    break;
  }
  case "book": {
    const [offer_id, passenger_id, total_amount, total_currency, scanner_request_id] = args;
    if (!total_currency) throw new Error("usage: book <offer_id> <passenger_id> <amount> <currency> [scanner_request_id]");
    const input = { offer_id, passenger_id, total_amount, total_currency, ...(scanner_request_id && { scanner_request_id }) };

    // Booking is customer-only; do not route it through the agent.
    const { t3n, tenantDid, contract } = await signIn();
    await ensureCustomerBookingGrant(t3n, tenantDid, contract);
    const out = await t3n.executeAndDecode({
      contract_id: contract,
      contract_version: VERSION,
      function_name: "book-offer",
      input,
    });
    console.log(JSON.stringify(out, null, 2));
    break;
  }
  default:
    console.log("commands: setup [--with-scanner] | save-traveller [file] | grant | fund-agent [credits] | search <from> <to> <date> | book <offer> <passenger> <amount> <currency> [scanner_request_id]");
    process.exitCode = cmd ? 2 : 0;
}
