/**
 * Noah Launchpad Terms for the CLI.
 *
 * The website asks every visitor to accept the Launchpad Terms before using it,
 * and the terms cover this skill too. The CLI's equivalent: the first `--send`
 * needs `--accept-terms`, which records the acceptance in a local file. Later
 * sends just print a one-line notice. When Noah publishes a new version, the
 * next send asks again. Dry runs never ask.
 *
 * Only the published version and its date are read, from Noah's public legal
 * endpoint (no login, no wallet, nothing sent about the user). The request
 * names this tool in its User-Agent: Noah's edge turns away clients that don't
 * say what they are (Node's default got a 403 on 18 Dec 2026, so a new version
 * went unnoticed). If the endpoint can't be reached, a recorded acceptance
 * still counts, so an outage never blocks a send; an acceptance recorded
 * without a version is checked by date the next time the endpoint answers.
 *
 * The acceptance is kept on this machine only. Noah has no record of it: the
 * website's equivalent is the wallet-signed login, which this tool doesn't do.
 */

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const TERMS_URL = "https://trynoah.ai/launchpad-terms";
const VERSION_URL = "https://relay.trynoah.ai/core/user/legal/launchpad-terms";

const acceptanceFile = () =>
  join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "noah-launch", "terms-accepted.json");

/** The terms Noah publishes now (`version`, and `effectiveDate` in ms), or null when they can't be read in time. */
async function currentTerms() {
  try {
    const res = await fetch(VERSION_URL, {
      headers: { "user-agent": "noah-launch (Noah Launchpad skill)", accept: "application/json" },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const doc = body?.data ?? body;
    if (typeof doc?.version !== "string") return null;
    return { version: doc.version, effectiveDate: Number.isFinite(doc.effectiveDate) ? doc.effectiveDate : null };
  } catch {
    return null;
  }
}

async function saveAcceptance(record) {
  const file = acceptanceFile();
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(record, null, 2) + "\n");
}

async function readAcceptance() {
  try {
    return JSON.parse(await readFile(acceptanceFile(), "utf8"));
  } catch {
    return null;
  }
}

/** Whether a dry run should mention --accept-terms for the coming send. */
export async function termsAccepted() {
  return Boolean(await readAcceptance());
}

/**
 * Call before anything is uploaded, signed or sent. Throws a plain-sentence
 * error when the terms haven't been accepted (or a newer version is out), and
 * records the acceptance when `accept` is true.
 */
export async function requireTerms(accept) {
  const terms = await currentTerms();
  const version = terms?.version ?? null;
  if (accept) {
    await saveAcceptance({ url: TERMS_URL, version, acceptedAt: new Date().toISOString() });
    return;
  }
  const saved = await readAcceptance();
  if (!saved) {
    throw new Error(
      `Before the first send, read the Noah Launchpad Terms: ${TERMS_URL}\n` +
        `  If you agree to them, re-run this command with --accept-terms. It's asked once per terms version.`,
    );
  }
  if (!version) return; // Can't be read right now: the saved acceptance counts.
  if (saved.version) {
    if (version !== saved.version) {
      throw new Error(
        `The Noah Launchpad Terms changed (${saved.version} → ${version}). Read them: ${TERMS_URL}\n` +
          `  If you agree, re-run this command with --accept-terms.`,
      );
    }
    return;
  }
  // Accepted while the version couldn't be read. The terms at that link were
  // the ones in force then, so the acceptance covers this version unless it
  // took effect afterwards.
  const acceptedAt = Date.parse(saved.acceptedAt);
  if (terms.effectiveDate && Number.isFinite(acceptedAt) && terms.effectiveDate > acceptedAt) {
    throw new Error(
      `The Noah Launchpad Terms changed since you accepted them (now ${version}). Read them: ${TERMS_URL}\n` +
        `  If you agree, re-run this command with --accept-terms.`,
    );
  }
  await saveAcceptance({ ...saved, version }).catch(() => {}); // Fill the version in; never fail a send over it.
}

/** The line every send prints. */
export const termsNotice = () => `By sending, you accept the Noah Launchpad Terms: ${TERMS_URL}`;
