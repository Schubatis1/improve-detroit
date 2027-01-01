// One-time backlog fix (Adam's decision, Jan 1, 2027): Bike Bureau creates a
// duplicate SeeClickFix issue for every submission, so reports that were
// already filed with the City of Detroit must not be submitted to Bike
// Bureau. This flips every history entry whose bikeBureauStatus is 'pending'
// AND that is not a suppressed report (i.e. it has a real SeeClickFix issue)
// to 'skipped-city-filed', which the submit script never picks up.
// Suppressed reports keep 'pending' — Bike Bureau is their only public
// record. Dry run by default; pass --live to write.
const admin = require("firebase-admin");
const fs = require("fs");
const path = require("path");
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(fs.readFileSync(path.join(__dirname, "..", "Secrets", "serviceAccountKey.json"), "utf8"))) });
(async () => {
  const live = process.argv.includes("--live");
  const user = await admin.auth().getUserByEmail("aschubatis@gmail.com");
  const db = admin.firestore();
  const col = db.collection("users").doc(user.uid).collection("history");
  const snap = await col.where("bikeBureauStatus", "==", "pending").get();
  const cityFiled = [];
  let suppressedCount = 0;
  for (const doc of snap.docs) {
    if (doc.data().suppressed === true) suppressedCount++;
    else cityFiled.push(doc);
  }
  console.log(`pending total: ${snap.size}; suppressed (kept pending): ${suppressedCount}; city-filed (to skip): ${cityFiled.length}`);
  console.log("city-filed ids:", cityFiled.map((d) => d.id).join(", "));
  if (!live) {
    console.log("dry run only; pass --live to write");
    process.exit(0);
  }
  const batch = db.batch();
  for (const doc of cityFiled) {
    batch.set(doc.ref, {
      bikeBureauStatus: "skipped-city-filed",
      bikeBureauNote: "Skipped Jan 1, 2027: already filed with the City of Detroit; Bike Bureau submission would create a duplicate SeeClickFix issue.",
    }, { merge: true });
  }
  if (cityFiled.length) await batch.commit();
  console.log("updated city-filed entries:", cityFiled.length);
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
