#!/usr/bin/env node
/**
 * Print the latest playback diagnostic reports (sent from "Signaler un problème").
 *
 * Usage:
 *   node scripts/diag-reports.js            # 5 latest reports, full timelines
 *   node scripts/diag-reports.js 1          # latest only
 *   node scripts/diag-reports.js <docId>    # one report
 *
 * Against the emulators: FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 node scripts/diag-reports.js
 * Prod needs application default credentials (gcloud auth application-default login).
 */

import admin from 'firebase-admin';
import { getFirestore } from 'firebase-admin/firestore';
import { readFileSync } from 'fs';

const PROJECT = process.env.GCLOUD_PROJECT
  || JSON.parse(readFileSync(new URL('../.firebaserc', import.meta.url))).projects.default;
if (admin.apps.length === 0) admin.initializeApp({ projectId: PROJECT });
const db = getFirestore();

// A gap this long between two entries means the page's JS wasn't running.
const GAP_MS = 60_000;

const hhmmss = (ts) => new Date(ts).toLocaleTimeString('fr-FR', { timeZone: 'Europe/Paris' });

function line(e) {
  const a = e.a || {};
  const audio = e.a
    ? `${a.paused ? '⏸' : '▶'} ${a.t}/${a.d ?? '?'}s rs${a.rs} ns${a.ns} ${a.src}${a.buf != null ? ` buf${a.buf}s` : ''}${a.err ? ` ERR${a.err}` : ''}`
    : '';
  const flags = [e.vis === 'hidden' ? 'hidden' : '', e.online === false ? 'OFFLINE' : '', e.net || ''].filter(Boolean).join(' ');
  const data = e.data ? ` ${JSON.stringify(e.data)}` : '';
  return `${hhmmss(e.ts)}  ${e.ev.padEnd(18)} ${audio.padEnd(44)} ${flags.padEnd(14)} ${e.track || ''}${data}`;
}

function print(doc) {
  const r = doc.data();
  const when = r.createdAt?.toDate?.().toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  console.log(`\n=== ${doc.id} · ${r.email} · ${when}`);
  console.log(`    ${r.ua}`);
  if (r.device) {
    const d = r.device;
    console.log(`    appareil: ${d.model || '?'} · ${d.platform || '?'} ${d.platformVersion || ''} · ${d.browser || '?'}`);
  }
  console.log(`    build ${r.build?.commit} · standalone=${r.standalone}`);
  if (r.note) console.log(`    note: ${r.note}`);
  let prev = null;
  for (const e of r.entries || []) {
    if (prev && e.ts - prev > GAP_MS) console.log(`          ┄┄┄ ${Math.round((e.ts - prev) / 1000)}s sans activité JS ┄┄┄`);
    console.log(line(e));
    prev = e.ts;
  }
}

async function run() {
  const arg = process.argv[2];
  if (arg && !/^\d+$/.test(arg)) {
    const doc = await db.collection('diagReports').doc(arg).get();
    if (!doc.exists) throw new Error(`No report ${arg}`);
    print(doc);
    return;
  }
  const snap = await db.collection('diagReports').orderBy('createdAt', 'desc').limit(Number(arg) || 5).get();
  if (snap.empty) console.log('Aucun rapport.');
  snap.docs.reverse().forEach(print);
}

run().catch((err) => { console.error(err); process.exit(1); });
