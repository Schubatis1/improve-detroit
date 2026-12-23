#!/usr/bin/env node
/**
 * One-off diagnostic for Bike Bureau submissions that never confirm.
 *
 * Built Dec 22, 2026 after entry #22771780 (and #22771843 in the same
 * evening run) clicked Submit and produced no outcome signal at all --
 * button still visible, no confirmation text, no navigation -- even after
 * the new 90-second multi-signal wait in submit-to-bikebureau.js. Other
 * entries confirm in under 20 seconds, so something about these
 * submissions stalls silently. This script submits ONE entry in a headed
 * browser and records exactly what the form does afterward: screenshots
 * and page-state samples every 5 seconds for the watch window, plus
 * console errors, page errors, failed requests, and HTTP >= 400
 * responses for loudbicycle.com.
 *
 * Status safety: the entry is marked 'submitted' ONLY if a definitive
 * confirmation signal appears during the watch (same signals as
 * waitForSubmissionOutcome). Otherwise the Firestore entry is left
 * completely untouched, so a later normal run can retry it.
 *
 * Usage:
 *   DISPLAY=:0 node scripts/diagnose-bb-submit.js --issue 22771780 \
 *     --service-account Secrets/serviceAccountKey.json [--watch-seconds 150]
 *
 * Output: scripts/bb-diagnostics/<issue>-<timestamp>/ with screenshots,
 * samples.json, and notes.log.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const admin = require('firebase-admin');
const { chromium } = require('playwright');
const bb = require('./submit-to-bikebureau.js');

function parseDiagArgs(argv) {
    const args = { email: 'aschubatis@gmail.com', watchSeconds: 150 };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--issue') args.issue = argv[++i];
        else if (a === '--email') args.email = argv[++i];
        else if (a === '--service-account') args.serviceAccount = argv[++i];
        else if (a === '--watch-seconds') args.watchSeconds = parseInt(argv[++i], 10);
    }
    if (!args.issue) throw new Error('--issue <history entry id> is required.');
    return args;
}

async function main() {
    const args = parseDiagArgs(process.argv.slice(2));
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outDir = path.join(__dirname, 'bb-diagnostics', `${args.issue}-${stamp}`);
    fs.mkdirSync(outDir, { recursive: true });
    const notesPath = path.join(outDir, 'notes.log');
    const log = (msg) => {
        const line = `${new Date().toISOString()} ${msg}`;
        console.log(line);
        fs.appendFileSync(notesPath, line + '\n');
    };

    const serviceAccount = bb.loadServiceAccount(args);
    admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
    const user = await admin.auth().getUserByEmail(args.email);
    const db = admin.firestore();
    const docRef = db.collection('users').doc(user.uid).collection('history').doc(args.issue);
    const snap = await docRef.get();
    if (!snap.exists) throw new Error(`History entry ${args.issue} not found.`);
    const entry = snap.data();
    log(`Entry ${args.issue}: status=${entry.bikeBureauStatus} plate=${entry.plate || '(none)'} photoUrl=${entry.photoUrl ? 'present' : 'MISSING'}`);
    if (!entry.photoUrl) throw new Error('Entry has no photoUrl; nothing to diagnose.');

    const tempPhotoPath = path.join(os.tmpdir(), `bikebureau-diag-${args.issue}.jpg`);
    await bb.downloadToTempFile(entry.photoUrl, tempPhotoPath);
    log(`Photo downloaded to ${tempPhotoPath} (${fs.statSync(tempPhotoPath).size} bytes).`);

    const browser = await chromium.launch({ headless: false });
    const page = await browser.newPage();
    // Same fix as submit-to-bikebureau.js (Dec 23, 2026): the 2 AM
    // diagnostic showed Submit blocked because the form never got a
    // location. Provide this entry's recorded coordinates to the browser
    // context before the form loads.
    if (entry.lat && entry.lng) {
        await page.context().setGeolocation({ latitude: entry.lat, longitude: entry.lng }).catch(() => {});
        await page.context().grantPermissions(['geolocation'], { origin: 'https://loudbicycle.com' }).catch(() => {});
        log(`Browser geolocation set to entry coordinates ${entry.lat}, ${entry.lng}.`);
    } else {
        log('Entry has no lat/lng recorded; browser geolocation NOT set.');
    }
    page.on('console', (msg) => log(`[console ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => log(`[pageerror] ${err.message}`));
    page.on('requestfailed', (req) => log(`[requestfailed] ${req.method()} ${req.url()} -- ${req.failure() ? req.failure().errorText : 'unknown'}`));
    page.on('response', (res) => {
        if (res.status() >= 400 && res.url().includes('loudbicycle.com')) {
            log(`[response ${res.status()}] ${res.request().method()} ${res.url()}`);
        }
    });

    const samples = [];
    let confirmedSignal = null;
    try {
        await bb.fillSubmitForm(page, entry, tempPhotoPath, true);
        await page.screenshot({ path: path.join(outDir, 'after-fill.png'), fullPage: true });
        log('Form filled; screenshot after-fill.png saved.');

        const submitButton = page.getByRole('button', { name: /^submit report$/i });
        const startUrl = page.url();
        await submitButton.click();
        const clickedAt = Date.now();
        log(`Submit clicked at ${new Date(clickedAt).toISOString()} (url: ${startUrl}).`);
        await page.screenshot({ path: path.join(outDir, 't0-just-clicked.png'), fullPage: true }).catch(() => {});

        const deadline = clickedAt + args.watchSeconds * 1000;
        const shotAt = new Set([15, 30, 60, 120]);
        while (Date.now() < deadline && !confirmedSignal) {
            await page.waitForTimeout(5000);
            const tSec = Math.round((Date.now() - clickedAt) / 1000);
            const btnVisible = await submitButton.isVisible().catch(() => false);
            const btnEnabled = await submitButton.isEnabled().catch(() => false);
            const bodyText = (await page.locator('body').innerText().catch(() => ''))
                .replace(/\s+/g, ' ').slice(0, 400);
            const sample = { tSec, url: page.url(), btnVisible, btnEnabled, bodyText };
            samples.push(sample);
            log(`t+${tSec}s url=${sample.url} submitVisible=${btnVisible} submitEnabled=${btnEnabled} body="${bodyText.slice(0, 120)}..."`);
            if (shotAt.has(tSec) || tSec >= args.watchSeconds - 5) {
                await page.screenshot({ path: path.join(outDir, `t${tSec}.png`), fullPage: true }).catch(() => {});
            }
            if (!btnVisible) confirmedSignal = 'submit button hid';
            else if (page.url() !== startUrl) confirmedSignal = 'page navigated after submit';
            else if (/thank you|submitted|successfully|we received|report received/i.test(bodyText)) confirmedSignal = 'confirmation text appeared';
        }
        await page.screenshot({ path: path.join(outDir, 'final.png'), fullPage: true }).catch(() => {});
    } catch (err) {
        log(`Diagnostic run error: ${err.message}`);
        await page.screenshot({ path: path.join(outDir, 'error.png'), fullPage: true }).catch(() => {});
    } finally {
        fs.writeFileSync(path.join(outDir, 'samples.json'), JSON.stringify(samples, null, 2));
        await browser.close().catch(() => {});
        fs.rmSync(tempPhotoPath, { force: true });
    }

    if (confirmedSignal) {
        log(`CONFIRMED via signal: ${confirmedSignal}. Marking entry submitted.`);
        await docRef.set(
            { bikeBureauStatus: 'submitted', bikeBureauSubmittedAt: new Date().toISOString(), bikeBureauNote: `Confirmed via diagnostic run (${confirmedSignal}).` },
            { merge: true }
        );
    } else {
        log('NO confirmation signal during the watch window. Entry left untouched (still pending).');
    }
    log(`Diagnostic output in ${outDir}`);
}

if (require.main === module) {
    main().catch((err) => {
        console.error(err);
        process.exit(1);
    });
}
