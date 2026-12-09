import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadStyles } from "./helpers/styles.mjs";
import {
  DEFAULT_RPC_TIMEOUT_MS,
  rpcTimeoutMs,
} from "@minih-agent/shared";

const read = (relativePath) =>
  readFile(new URL(relativePath, import.meta.url), "utf8");

const settingsPage = await read("../src/features/settings/SettingsPage.tsx");
const settingsDestination = await read(
  "../src/features/settings/SettingsDestination.tsx",
);
const settingsIndex = await read("../src/lib/settings-search.ts");
const syncPage = await read("../src/components/settings/ConfigSyncPage.tsx");
const syncSkipped = await read("../src/components/settings/ConfigSyncSkipped.tsx");
const syncApi = await read("../src/lib/config-sync-api.ts");
const syncProgressPanel = await read(
  "../src/components/settings/ConfigSyncProgressPanel.tsx",
);
const syncSetupCard = await read(
  "../src/components/settings/ConfigSyncSetupCard.tsx",
);
const syncPreferences = await read(
  "../src/features/settings/config-sync-preferences.ts",
);
const syncIpc = await read("../electron/main/ipc/config-sync-ipc.ts");
const styles = await loadStyles();
const syncProtocol = await read("../../../packages/shared/src/protocol.ts");
const rpcTimeouts = await read("../../../packages/shared/src/rpc-timeouts.ts");
const hostRuntime = await read("../electron/main/runtime/host.ts");
const api = await read("../src/lib/api.ts");
const progressModel = await read(
  "../src/features/settings/config-sync-progress.ts",
);
const syncError = await read(
  "../src/components/settings/ConfigSyncError.tsx",
);

test("cloud sync is Experimental and available in packaged Settings", () => {
  // The sync page is the only surface that renders the form: it is the accounts
  // category's cloud-sync destination, and nothing else embeds it.
  assert.match(settingsDestination, /tab === "sync" && !tabHidden && <ConfigSyncPage \/>/);
  assert.match(settingsIndex, /id: "sync"/);
  assert.doesNotMatch(settingsIndex, /id: "sync"[\s\S]{0,400}developmentOnly: true/);
  assert.match(settingsIndex, /experimentalBadgeKey: "settings\.configSync\.experimental"/);
  assert.match(settingsIndex, /settings\.configSync\.connectionTitle/);
  assert.match(settingsIndex, /"settings\.configSync\.experimental"/);
});

test("cloud sync keeps credentials and vault operations on the host boundary", () => {
  assert.match(syncPage, /configSyncApi\.configure\(/);
  assert.match(syncPage, /applyState\(await configSyncApi\.syncNow\(\)\)/);
  // HTTP policy remains Host-owned; unsafe conditional-write fallback is gone.
  assert.doesNotMatch(syncPage, /allowInsecureHttp|appendOnly|remoteMode/);
  assert.match(syncSetupCard, /settings\.configSync\.modeBackup/);
  assert.match(syncSetupCard, /settings\.configSync\.modeSync/);
  assert.match(syncPage, /configSyncApi\.unlock\(/);
  // Project folders are device-local, so the page offers no mapping action;
  // the preview row can only ever report zero.
  assert.doesNotMatch(syncPage, /configSyncApi\.mapProject\(|onMapProject|mapProjectPath/);
  assert.match(syncPage, /configSyncApi\.listHistory\(/);
  assert.match(syncPage, /configSyncApi\.restore\(/);
  assert.match(syncPage, /configSyncApi\.changePassword\(/);
  assert.doesNotMatch(syncPage, /paths: paths/);
  assert.match(syncPage, /window\.confirm\(/);
  assert.doesNotMatch(syncPage, /lastVaultKey|portableApiKey|decryptedResource/);
  assert.match(syncIpc, /callHost\("configSync\.configure"/);
  assert.match(syncIpc, /callHost\("configSync\.mapProject"/);
  assert.match(syncIpc, /callHost\("configSync\.restore"/);
  assert.match(syncIpc, /callHost\("configSync\.changePassword"/);
});

test("cloud sync keeps a non-sensitive draft and paints cached state first", () => {
  assert.match(syncPage, /getCachedConfigSyncState\(\)/);
  assert.match(syncPage, /getCachedConfigSyncHistory\(\)/);
  assert.match(syncPage, /writeConfigSyncDraft\(/);
  assert.equal(syncPreferences.includes("pi.desktop.configSyncRouterDraft.v1"), true);
  assert.doesNotMatch(syncPage, /if \(loading\) \{[\s\S]{0,180}return \(/);
  assert.match(syncPreferences, /passwords are never copied into renderer persistence/);
  assert.match(syncPreferences, /CONFIG_SYNC_DRAFT_STORAGE_KEY/);
  assert.match(syncPreferences, /saved\?: boolean/);
  assert.match(syncPreferences, /store\.setItem\(CONFIG_SYNC_DRAFT_STORAGE_KEY/);
  assert.doesNotMatch(syncPreferences, /appPassword|backupPassword/);
});

test("the account card replaces the S3 connection form and gates setup on the router account", () => {
  // Connected: read-only account summary plus a payload-free connection probe.
  assert.match(syncSetupCard, /accountConnected \? \(/);
  assert.match(syncSetupCard, /settings\.configSync\.accountTitle/);
  assert.match(syncSetupCard, /settings\.configSync\.accountEndpointLabel/);
  assert.match(syncSetupCard, /state\?\.accountEndpoint/);
  assert.match(syncPage, /const result = await configSyncApi\.test\(\);/);
  assert.match(syncSetupCard, /settings\.configSync\.testConnection/);
  assert.match(syncSetupCard, /settings\.configSync\.accountBackupNote/);
  // Not connected: prompt card routes to Accounts, and setup stays disabled.
  assert.match(syncSetupCard, /settings\.configSync\.accountRequiredTitle/);
  assert.match(syncSetupCard, /settings\.configSync\.accountRequiredBody/);
  assert.match(syncSetupCard, /settings\.configSync\.goToAccounts/);
  assert.match(syncPage, /setSettingsTab\("accounts"\)/);
  assert.match(syncPage, /const connectionReady = state\?\.accountConnected === true;/);
  assert.doesNotMatch(syncPage, /configSyncTestInput|secretAccessKey|sessionToken|pathStyle|accessKeyId/);
  // The connected summary names the account endpoint, not a bucket.
  assert.match(syncSetupCard, /<span aria-label=\{t\("settings\.configSync\.accountEndpointLabel"\)\}>/);
  assert.doesNotMatch(syncPage, /state\.bucket/);
});

test("cloud sync settings remain usable on narrow surfaces", () => {
  assert.match(
    styles,
    /\.settings-config-sync-form,\n  \.settings-config-sync-categories \{\n    grid-template-columns: minmax\(0, 1fr\);/s,
  );
  assert.match(styles, /\.settings-config-sync-approval \{[\s\S]*flex-direction: column;/s);
});

test("a running sync reports progress across the existing host bridge", () => {
  // The sync is one request, so the report has to travel the same
  // notification path the change notice already uses.
  assert.match(
    syncProtocol,
    /configSyncProgress: "minih-agent-desktop\/configSync\/event\/progress"/,
  );
  assert.match(
    hostRuntime,
    /method === "configSync\.progress"[\s\S]{0,400}sendToRenderer\(IPC\.event\.configSyncProgress/,
  );
  assert.match(
    syncApi,
    /onProgress: \(listener: \(progress: ConfigSyncProgress\) => void\)/,
  );
});

test("the sync page follows progress while it runs a sync of its own", () => {
  // Automatic syncs stay silent, and the subscription is dropped with the page.
  assert.match(syncPage, /useEffect\(\(\) => configSyncApi\.onProgress\(/);
  // Enabling a vault runs the same full sync as "sync now", so both gate it.
  assert.match(
    syncPage,
    /\(syncing \|\| busy === "sync" \|\| busy === "configure"\) && progress/,
  );
  // The request's own answer ends the run, so the last report is cleared when
  // it settles instead of outliving the sync it described.
  assert.match(syncPage, /setProgress\(null\);/);
});

test("the progress line renders before the status card a first enable has not built", () => {
  // The slowest sync of all is the first enable: it runs while `configured` is
  // still false, and the status card does not exist yet. So the line cannot sit
  // inside the `{configured ? …}` block that owns that card. Source order pins
  // it: the line appears exactly once, earlier than the gate.
  // The panel owns the markup; the page mounts it exactly once, before the
  // `{configured ? …}` block that owns the status card.
  assert.equal(
    syncPage.split("<ConfigSyncProgressPanel").length - 1,
    1,
    "the page mounts exactly one progress line",
  );
  const progressAt = syncPage.indexOf("<ConfigSyncProgressPanel");
  const configuredAt = syncPage.indexOf("{configured ? (");
  assert.ok(configuredAt > 0, "the configured gate is still rendered");
  assert.ok(
    progressAt > 0 && progressAt < configuredAt,
    "the progress line must render before the {configured ? …} gate",
  );
  assert.match(syncProgressPanel, /className="settings-config-sync-progress"/);
});

test("the sync card reports each phase with a readable fraction", () => {
  assert.match(syncProgressPanel, /t\(view\.phaseKey\)/);
  assert.match(syncProgressPanel, /settings\.configSync\.progressTitle/);
  assert.match(syncProgressPanel, /settings\.configSync\.progress\.objects/);
  assert.match(syncProgressPanel, /settings\.configSync\.progress\.bytes/);
  assert.match(
    progressModel,
    /import type \{ ConfigSyncPhase, ConfigSyncProgress \} from "@minih-agent\/shared";/,
  );
  assert.match(progressModel, /^export const CONFIG_SYNC_PHASE_KEYS/m);
  for (const phase of [
    "capture",
    "download",
    "merge",
    "upload",
    "apply",
  ]) {
    assert.match(
      progressModel,
      new RegExp(`settings\\.configSync\\.progress\\.phase\\.${phase}`),
    );
  }
});

test("the sync card exposes the fraction to assistive technology", () => {
  assert.match(syncProgressPanel, /role="progressbar"/);
  assert.match(syncProgressPanel, /aria-valuemin=\{0\}/);
  assert.match(syncProgressPanel, /aria-valuemax=\{100\}/);
  assert.match(syncProgressPanel, /aria-valuenow=\{view\.percent\}/);
  assert.match(
    syncProgressPanel,
    /aria-valuetext=\{view\.fraction \?\? undefined\}/,
  );
  // A report with no announced total draws no bar: the phase name stays the
  // only status text, so the card never shows an invented fraction.
  assert.match(syncProgressPanel, /\{view\.determinate \? \(/);
  assert.match(
    styles,
    /\.settings-config-sync-progress-bar \{[\s\S]*?border-radius: var\(--radius-full\);/,
  );
  assert.match(styles, /\.settings-config-sync-progress-figures \{/);
});

test("a manual sync has no total-request RPC timeout", () => {
  assert.ok(rpcTimeouts.includes('if (method === "configSync.syncNow") return undefined;'));
  assert.equal(rpcTimeoutMs("configSync.syncNow", {}), undefined);
  assert.equal(rpcTimeoutMs("configSync.getState", {}), DEFAULT_RPC_TIMEOUT_MS);
});

test("a failed sync reads as one alert, not a stray paragraph", () => {
  // The notice is the page's error summary: announced once, with the error
  // signal carried by a single frame instead of an inline bold label.
  assert.match(
    syncError,
    /className="settings-config-sync-alert" role="alert"/,
  );
  assert.match(syncError, /<IconTriangleAlert[\s\S]{0,120}size=\{16\}/);
  assert.match(syncError, /className="settings-config-sync-alert-title"/);
  assert.match(syncError, /className="settings-config-sync-alert-text"/);
  // The raw host text stays opt-in behind the existing disclosure.
  assert.match(syncError, /className="settings-config-sync-alert-details"/);
  assert.match(
    syncError,
    /<summary>\{t\("settings\.configSync\.errorDetails"\)\}<\/summary>/,
  );
  assert.match(syncError, /<pre>\{message\}<\/pre>/);
});

test("the sync alert paints its surface from theme tokens", () => {
  assert.match(
    styles,
    /\.settings-config-sync-alert \{[\s\S]*?border: 1px solid color-mix\(in srgb, var\(--ds-error\) 30%, transparent\);[\s\S]*?background: color-mix\(in srgb, var\(--ds-error\) 8%, transparent\);/s,
  );
  assert.match(styles, /\.settings-config-sync-alert-icon \{[\s\S]*?color: var\(--ds-error\);/s);
  // The host text keeps its own plate so a long provider detail never widens
  // the notice.
  assert.match(
    styles,
    /\.settings-config-sync-alert-details > pre \{[\s\S]*?overflow-wrap: anywhere;/s,
  );
  // `--ds-danger` is defined by no theme, so the error ink it named silently
  // fell back to inherited text. Settings errors resolve through `--ds-error`.
  assert.doesNotMatch(styles, /var\(--ds-danger\)/);
  assert.match(
    styles,
    /\.settings-storage-message\.error \{\n  color: var\(--ds-error\);/,
  );
});

test("a skill too large to sync waits for the user's answer", () => {
  // Nothing of an oversized skill leaves the device until the user decides, so
  // the card has to ask: one translated line per skipped entity, and the two
  // answers with the stored one marked as pressed.
  assert.match(syncPage, /<ConfigSyncSkipped\b/);
  assert.match(syncPage, /entities=\{state\?\.skippedEntities\}/);
  assert.match(
    syncSkipped,
    /<SettingsCard title=\{t\("settings\.configSync\.skippedPackagesTitle"\)\}>/,
  );
  assert.match(
    syncSkipped,
    /t\("settings\.configSync\.skippedPackagesDescription"\)/,
  );
  assert.match(syncSkipped, /skippedEntityGroups\(entities\)/);
  // A linked folder is a notice, not a size question: the two causes never
  // share a heading.
  assert.match(syncSkipped, /settings\.configSync\.skippedNoticesTitle/);
  assert.match(
    syncSkipped,
    /t\(skippedEntityMessageKey\(entity\.reason\), \{\n\s*name: entity\.name,\n\s*actual: entity\.actual,\n\s*limit: entity\.limit,/,
  );
  assert.match(
    syncSkipped,
    /\(\["document", "skip"\] as const\)\.map\(\(choice\) => \(/,
  );
  assert.match(syncSkipped, /aria-pressed=\{entity\.choice === choice\}/);
  assert.match(syncPage, /decideSkillPackage\(skillId, choice\)/);
  assert.match(
    syncApi,
    /setSkillChoice: \(input: ConfigSyncSetSkillChoiceInput\) =>\n    invoke<ConfigSyncState>\(IPC\.invoke\.configSyncSetSkillChoice, input\),/,
  );
  // The answer goes through its own IPC channel, not through a settings write.
  assert.match(syncIpc, /callHost\("configSync\.setSkillChoice"/);
});
