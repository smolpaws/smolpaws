import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { keychainGet } from '../../../src/shared/keychain.js';
import { loadConfig, MAIN_GROUP_FOLDER } from '../../whatsapp/src/config.js';
import { listenForMail, mailIntake } from './agentMail.js';

async function main(): Promise<void> {
  const inbox = process.env.SMOLPAWS_AGENTMAIL_INBOX?.trim();
  const config = loadConfig();
  const owners = Object.keys(config.registeredGroups).filter(jid => config.registeredGroups[jid].folder === MAIN_GROUP_FOLDER);
  if (!inbox || owners.length !== 1 || !config.relayDbPath) throw new Error('Invalid mail destination');
  const directory = join(config.whatsappDir, 'agentmail');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const marker = join(directory, `${encodeURIComponent(inbox)}.since`);
  try { writeFileSync(marker, new Date().toISOString(), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const since = Date.parse(readFileSync(marker, 'utf8'));
  if (!Number.isFinite(since)) throw new Error('Invalid mail activation time');
  const db = new Database(config.relayDbPath, { fileMustExist: true });
  const controller = new AbortController();
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
  try {
    await listenForMail({ inbox, since, wake: mailIntake(db, owners[0]), apiKey: () => keychainGet('AGENTMAIL_API_KEY') }, controller.signal);
  } finally { db.close(); }
}

main().catch(() => {
  console.error('[agentmail] startup failed; check inbox, activation time and WhatsApp Main configuration');
  process.exitCode = 1;
});
