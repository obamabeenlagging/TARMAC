import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import jpeg from 'jpeg-js';
import { createStore } from './db/store.js';
import { seedStore } from './db/seed.js';
import { decodeCapture } from './services/imageAnalysis.js';
import { fingerprint, requireFresh, remember, indexLegacyEvidence } from './services/evidenceReplay.js';
import { createVerificationService } from './services/verificationService.js';

const photo = await readFile(new URL('../../client/public/images/citizen-warranty-camera.jpg',import.meta.url));
const url = bytes => 'data:image/jpeg;base64,' + bytes.toString('base64');
const print = async bytes => fingerprint(await decodeCapture({ image_data_url:url(bytes) },'test'));

test('JPEG copies and changed watermark fail before inference',async () => {
  const store = await createStore({mode:'memory'});
  const original = await print(photo);
  await store.transaction(tx=>remember(tx,randomUUID(),'after',original));
  let requests = 0;
  const vision = createVerificationService({
    visionUrl:'', agnesKey:'test', requireAgnes:true,
    fetchImpl: async () => { requests++; throw Error('Should not run'); },
  });
  const bitmap = jpeg.decode(photo);
  const check = bytes => vision.verifyWarranty({
    camera_locked:true, captured_at:new Date().toISOString(), lat:12, lng:77, image_data_url:url(bytes),
  },{center_lat:12,center_lng:77},candidate=>store.transaction(tx=>requireFresh(tx,candidate)));
  for (const quality of [95,78,45,25,10]) {
    await assert.rejects(check(jpeg.encode(bitmap,quality).data),{status:422});
  }
  bitmap.data.fill(15, Math.floor(bitmap.height * 0.80) * bitmap.width * 4);
  await assert.rejects(check(jpeg.encode(bitmap,75).data),{status:422});
  assert.equal(requests,0);
  await store.close();
});

test('legacy inline and storage evidence are indexed once and survive a JSON restart',async t => {
  const mockFile = join(tmpdir(),'tarmac-replay-' + randomUUID() + '.json');
  t.after(()=>unlink(mockFile));
  const open = () => createStore({mode:'json',mockFile});
  const store = await open();
  await seedStore(store);
  const [report] = await store.list('reports');
  const [proof] = await store.list('milestones',{stage:'completion_50'});
  await store.update('reports',report.id,{image_data_url:url(photo)});
  await store.update('milestones',proof.id,{after_image_url:'sb:legacy'});
  await store.close();
  const old = JSON.parse(await readFile(mockFile,'utf8'));
  delete old.evidence_fingerprints;
  await writeFile(mockFile,JSON.stringify(old));
  const migrated = await open();
  const storage = {read:async ref=>ref==='sb:legacy'?url(photo):ref};
  await indexLegacyEvidence(migrated,storage);
  await indexLegacyEvidence(migrated,{read:async()=>assert.fail('unexpected second download')});
  assert.deepEqual((await migrated.list('evidence_fingerprints')).map(r=>r.slot).sort(),['after','report']);
  await migrated.close();
  const restored = await open();
  const replay = await print(jpeg.encode(jpeg.decode(photo),45).data);
  await assert.rejects(restored.transaction(tx=>requireFresh(tx,replay)),{status:422});
  await restored.close();
});

test('concurrent check-ins cannot reserve the same photo for different jobs', async () => {
  const store = await createStore({mode:'memory'});
  const first = await print(photo);
  const second = await print(jpeg.encode(jpeg.decode(photo),45).data);
  const save = candidate => store.transaction(async tx=>{
    await tx.lockWorkflow();
    await requireFresh(tx,candidate);
    await remember(tx,randomUUID(),'warranty',candidate);
  });
  const results = await Promise.allSettled([save(first),save(second)]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(results.find(r=>r.status==='rejected').reason.status,422);
  assert.equal((await store.list('evidence_fingerprints')).length,1);
  await store.close();
});
