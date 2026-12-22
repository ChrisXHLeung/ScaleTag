import test from 'node:test';
import assert from './evidence.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import sharp from 'sharp';
import { PollStore, DAY } from '../src/store.js';
import { SQLiteStore } from '../src/sqlite-store.js';
import { createApp } from '../src/app.js';
const origin='https://scaletag.test';

for (const Store of [PollStore, SQLiteStore]) {
  test(`${Store.name}: pickup windows and temporary holds respect the original giveaway expiry`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'giveaway-hold-'));
    let now = 1000000000000;
    const store = new Store(dir, { clock: () => now, diskReserveBytes: 0 });
    await store.init();
    const server = createApp(store, { origin }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => {
      await new Promise((resolve) => server.close(resolve));
      store.close?.();
      await rm(dir, { recursive: true, force: true });
    });
    const request = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const input = {
      title: 'Reading chair, bench; \\ ' + '図書館入口'.repeat(12), description: 'Good condition', pickupLocation: 'Library',
      location: { latitude: 43, longitude: -79 }, mapVisible: true, retentionAccepted: true,
    };
    for (const pickupWindow of [
      { startsAt: now + 1000 },
      { startsAt: now + 4000, endsAt: now + 3000 },
      { startsAt: now - 2000, endsAt: now - 1000 },
      { startsAt: now - DAY, endsAt: now + 1000 },
      { startsAt: now + 1000, endsAt: now + 3 * DAY + 1 },
    ]) {
      assert.public.equal((await request('/api/sales', { ...input, pickupWindow })).status, 400);
    }
    const pickupWindow = { startsAt: now + 1000, endsAt: now + 2000 };
    const creation = await request('/api/sales', { ...input, pickupWindow });
    assert.public.equal(creation.status, 201);
    const { id, endsAt, manageKey: key } = await creation.json();
    const detail = `/api/sales/${id}`;
    const state = (state, fields) => request(`${detail}/state`, { key, state, ...fields });
    assert.deepEqual((await (await request(detail)).json()).pickupWindow, pickupWindow);
    const calendar = await request(`${detail}/pickup.ics`);
    assert.public.equal(calendar.status, 200);
    assert.public.match(calendar.headers.get('content-type'), /^text\/calendar/);
    assert.match(calendar.headers.get('content-disposition'), /attachment;.*\.ics/);
    assert.public.match(calendar.headers.get('cache-control'), /no-store/);
    assert.equal(calendar.headers.get('set-cookie'), null);
    const file = await calendar.text();
    for (const line of file.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
    const event = file.replace(/\r\n[ \t]/g, '');
    assert.ok(event.includes('SUMMARY:Reading chair\\, bench\\; \\\\ ' + '図書館入口'.repeat(12)));
    assert.ok(event.includes('DTSTART:20010909T014641Z\r\nDTEND:20010909T014642Z\r\n'));
    assert.ok(event.includes(`URL:${origin}/sale/${id}\r\n`));
    assert.doesNotMatch(event, /LOCATION:|Library|Good condition|\/manage/);
    assert.ok(!event.includes(key));
    assert.public.equal((await state('reserved', { reservedUntil: now + 1000, key: '0'.repeat(64) })).status, 403);
    for (const reservedUntil of [now, endsAt + 1, '1000000001000']) {
      assert.public.equal((await state('reserved', { reservedUntil })).status, 400);
    }
    const reservedUntil = now + 1000;
    for (let retry = 0; retry < 2; retry++) {
      const response = await state('reserved', { reservedUntil });
      assert.public.equal(response.status, 200);
      assert.public.equal((await response.json()).saleState, 'reserved');
    }
    const stored = (await store.read(id)).data;
    assert.public.equal((await request(`${detail}/pickup.ics`)).status, 404);
    assert.public.equal(stored.saleState, 'open', 'legacy state remains compatible');
    assert.equal(stored.endsAt, endsAt);
    for (const path of [detail, `/api/posts/${id}/social`]) {
      const status = await (await request(path)).json();
      assert.public.equal(status.saleState, 'reserved');
      assert.equal(status.reservedUntil, reservedUntil);
    }
    for (const path of ['/api/posts/search', '/api/map/search']) {
      const results = await (await request(path, { type: 'sale' })).json();
      assert.public.equal(results.polls[0].saleState, 'reserved');
    }
    now = reservedUntil;
    assert.public.equal((await (await request(detail)).json()).saleState, 'open');
    assert.public.equal((await request(`${detail}/pickup.ics`)).status, 200);
    assert.public.equal((await state('reserved', { reservedUntil: now + 1000 })).status, 200);
    for (let retry = 0; retry < 2; retry++) assert.public.equal((await state('open')).status, 200);
    const brief = { startsAt: now + 100, endsAt: now + 200 };
    assert.public.equal((await request(`${detail}/edit`, { key, pickupWindow: brief })).status, 200);
    const briefCalendar = await (await request(`${detail}/pickup.ics`)).text();
    assert.ok(briefCalendar.includes('DTSTART:20010909T014641Z\r\nDTEND:20010909T014642Z\r\n'));
    assert.public.equal((await (await request(detail)).json()).saleState, 'open');
    const replacement = { startsAt: now, endsAt: now + 5000 };
    const edited = await request(`${detail}/edit`, { key, pickupWindow: replacement });
    assert.public.equal(edited.status, 200);
    assert.deepEqual((await edited.json()).pickupWindow, replacement);
    now = replacement.endsAt;
    assert.public.equal((await request(`${detail}/pickup.ics`)).status, 404);
    const cleared = await request(`${detail}/edit`, { key, pickupWindow: null });
    assert.public.equal(cleared.status, 200);
    assert.public.equal((await cleared.json()).pickupWindow, undefined);
    assert.public.equal((await request(`${detail}/pickup.ics`)).status, 404);
    assert.public.equal((await state('reserved', { reservedUntil: now + 1000 })).status, 200);
    const claim = await state('claimed');
    assert.public.equal(claim.status, 200);
    assert.equal((await claim.json()).reservedUntil, undefined);
    assert.public.equal((await state('open')).status, 409);
    const poll = await store.create({ title: 'Old poll', signature: 'Neighbour', options: ['Yes', 'No'] });
    now += 31 * DAY;
    assert.public.equal((await request(`/api/sales/${poll.id}/pickup.ics`)).status, 404);
    assert.ok((await store.read(poll.id)).data, 'calendar lookup must leave unrelated expired records to regular pruning');
  });
}

for (const Store of [PollStore, SQLiteStore]) test(`${Store.name}: free giveaway lifecycle`, async t => {
 const dir=await mkdtemp(join(tmpdir(),'giveaway-')); let now=1000000000000;
 const store=new Store(dir,{clock:()=>now,diskReserveBytes:0}); await store.init();
 const server=createApp(store,{origin}).listen(0,'127.0.0.1'); await once(server,'listening');
 t.after(async()=>{await new Promise(r=>server.close(r));store.close?.();await rm(dir,{recursive:true,force:true});});
 const req=(path,body,cookie)=>fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:body===undefined?'GET':'POST',headers:{origin,'content-type':'application/json',...(cookie?{cookie}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
 const legacy=await store.create({type:'sale',title:'Old listing',description:'old',price:'CAD 50',options:[],images:[],signature:'Anonymous',location:{latitude:43,longitude:-79},mapVisible:true});
 const poll=await store.create({type:'poll',title:'Keep poll',options:['Yes','No'],signature:'Anonymous',location:{latitude:43,longitude:-79},mapVisible:true});
 assert.public.equal((await req(`/api/sales/${legacy.id}`)).status,404);
 assert.public.equal((await req(`/api/posts/${legacy.id}/social`)).status,404);
 await store.sweep(); assert.public.equal((await store.read(legacy.id)).data, null, 'legacy sale is removed'); assert.ok((await store.read(poll.id)).data, 'poll remains');
 assert.public.equal((await store.list({type:'sale'})).polls.length,0);
 assert.public.equal((await store.map({type:'sale'})).polls.length,0);
 const png=await sharp({create:{width:20,height:20,channels:3,background:'#123456'}}).png().toBuffer();
 const image=`data:image/png;base64,${png.toString('base64')}`;
 const input={title:'Chair',description:'Good condition',pickupLocation:'North library entrance',images:[image],location:{latitude:43,longitude:-79},mapVisible:true,retentionAccepted:true};
 assert.public.equal((await req('/api/sales',{...input,pickupLocation:''})).status,400);
 const created=await req('/api/sales',input); assert.public.equal(created.status,201); const post=await created.json();
 assert.match(post.images[0],/^data:image\/jpeg;base64,/);
 assert.public.equal((await req(`/api/sales/${post.id}/qr.png`)).status,200);
 assert.equal(post.endsAt-now,3*DAY); assert.equal(post.deleteAt-now,30*DAY); assert.equal(post.pickupLocation,input.pickupLocation); assert.public.equal(post.price,undefined);
 const social=await req(`/api/posts/${post.id}/social`);const cookie=social.headers.get('set-cookie').split(';')[0];
 const likes=await Promise.all(Array.from({length:5},()=>req(`/api/posts/${post.id}/likes`,{},cookie)));
 assert.ok(likes.every(x=>x.status===200));
 assert.equal((await (await req(`/api/posts/${post.id}/social`,undefined,cookie)).json()).totalLikes,1);
 assert.public.notEqual((await req(`/api/posts/${post.id}/offers`,{amount:'1',email:'buyer@example.com',message:'hello',privacyAccepted:true,nonBindingAccepted:true},cookie)).status,201);
 assert.public.equal((await req(`/api/sales/${post.id}/state`,{key:'a'.repeat(64),state:'closed'})).status,403);
 assert.public.equal((await req(`/api/sales/${post.id}/state`,{key:post.manageKey,state:'closed'})).status,200);
 for (const path of [`/api/sales/${post.id}`,`/sale/${post.id}`,`/api/sales/${post.id}/qr.png`,`/api/posts/${post.id}/social`]) assert.public.equal((await req(path)).status,404,path);
 for (const [path,body] of [['/api/posts/search',{type:'sale'}],['/api/map/search',{type:'sale'}]]) assert.public.equal((await (await req(path,body)).json()).polls.length,0);
 const claimed = await (await req('/api/sales', input)).json();
 const statePath = `/api/sales/${claimed.id}/state`;
 assert.public.equal((await req(statePath, { key: 'a'.repeat(64), state: 'claimed' })).status, 403);
 const claims = await Promise.all(Array.from({ length: 2 }, () =>
   req(statePath, { key: claimed.manageKey, state: 'claimed' })));
 assert.ok(claims.every(response => response.status === 200));
 assert.public.equal((await req(statePath, { key: claimed.manageKey, state: 'open' })).status, 409);
 assert.public.equal((await req(statePath, { key: claimed.manageKey, state: 'reserved', reservedUntil: now + 60000 })).status, 409);
 const details = await req(`/api/sales/${claimed.id}`);
 assert.public.equal(details.status, 200);
 assert.public.match(details.headers.get('cache-control'), /no-store/);
 const claimedDetails = await details.json();
 assert.equal(claimedDetails.saleState, 'claimed');
 assert.equal(claimedDetails.endsAt, claimed.endsAt);
 assert.equal(claimedDetails.title, input.title);
 assert.equal(Object.hasOwn(claimedDetails, 'pickupLocation'), false);
 for (const path of [`/sale/${claimed.id}`, `/api/sales/${claimed.id}/qr.png`]) {
   const response = await req(path);
   assert.public.equal(response.status, 200, path);
   assert.ok(!(await response.text()).includes(input.pickupLocation));
 }
 assert.public.equal(await store.count(), 1, 'only the poll remains discoverable');
 for (const path of ['/api/posts/search', '/api/map/search']) {
   const results = await (await req(path, { type: 'sale' })).json();
   assert.public.equal(results.polls.length, 0, path);
 }
 const removed = await (await req('/api/sales', input)).json();
 const removedApi = `/api/sales/${removed.id}`;
 const removedPage = `/sale/${removed.id}`;
 assert.public.equal((await req(`${removedApi}/state`, { key: removed.manageKey, state: 'claimed' })).status, 200);
 assert.public.equal((await req(`${removedApi}/state`, { key: 'a'.repeat(64), state: 'closed' })).status, 403);
 assert.public.equal((await req(`${removedApi}/state`, { key: removed.manageKey, state: 'closed' })).status, 200);
 for (const path of [removedPage, `${removedPage}/manage`, removedApi, `${removedApi}/qr.png`]) {
   assert.public.equal((await req(path)).status, 404, path);
 }
 const again = await (await req('/api/sales', input)).json();
 now += 3 * DAY - 1;
 assert.public.equal((await req(`/api/sales/${again.id}`)).status, 200);
 assert.public.equal((await req(`/sale/${claimed.id}`)).status, 200);
 now++;
 for (const id of [again.id, claimed.id]) {
   for (const path of [`/api/sales/${id}`, `/api/sales/${id}/qr.png`, `/sale/${id}`]) {
     assert.public.equal((await req(path)).status, 404, path);
   }
 }
 for (const path of ['/api/posts/search', '/api/map/search']) {
   assert.public.equal((await (await req(path, { type: 'sale' })).json()).polls.length, 0);
 }
 await store.sweep();
 assert.ok((await store.read(again.id)).data, 'expired giveaway stays stored');
 assert.ok((await store.read(claimed.id)).data, 'claimed giveaway stays stored');
 assert.ok((await store.read(removed.id)).data, 'taken-down giveaway stays stored');
 assert.public.equal((await store.read(legacy.id)).data, null, 'legacy sale removed');
 now += 27 * DAY;
 await store.sweep();
 for (const id of [again.id, claimed.id, removed.id]) {
   assert.public.equal((await store.read(id)).data, null, 'new giveaway is removed after 30 days');
 }
});
for (const Store of [PollStore,SQLiteStore]) test(`${Store.name}: restart removes legacy and expired giveaways`, async t => {
 const dir=await mkdtemp(join(tmpdir(),'giveaway-restart-')); let now=1000000000000;
 const store=new Store(dir,{clock:()=>now,diskReserveBytes:0}); await store.init();
 const common={type:'sale',title:'Chair',description:'Good',options:[],images:[],signature:'Anonymous',location:{latitude:43,longitude:-79},mapVisible:true};
 const legacy=await store.create({...common,price:'CAD 10'}), fresh=await store.create({...common,pickupLocation:'Library',giveawayVersion:1});
 store.close?.(); now+=31*DAY;
 const reopened=new Store(dir,{clock:()=>now,diskReserveBytes:0}); await reopened.init(); await reopened.sweep();
 assert.public.equal((await reopened.read(legacy.id)).data,null,'legacy record removed after restart and sweep');
 assert.public.equal((await reopened.read(fresh.id)).data,null,'new giveaway cleaned after 30 days');
 reopened.close?.(); await rm(dir,{recursive:true,force:true});
});

for (const Store of [PollStore, SQLiteStore]) {
  for (const lifecycle of ['closed', 'expired']) {
    test(`${Store.name}: ${lifecycle} giveaways occupy capacity until swept`, async (t) => {
      const dir = await mkdtemp(join(tmpdir(), 'giveaway-capacity-'));
      const createdAt = 1000000000000;
      let now = createdAt;
      const store = new Store(dir, {
        clock: () => now,
        diskReserveBytes: 0,
        maxPolls: 2,
      });
      t.after(async () => {
        store.close?.();
        await rm(dir, { recursive: true, force: true });
      });
      await store.init();

      const sale = { type: 'sale', title: 'Chair', options: [] };
      const legacy = await store.create({ ...sale, price: 'CAD 10' });
      const giveaway = { ...sale, pickupLocation: 'Library', giveawayVersion: 1 };
      const post = await store.create(giveaway);
      assert.public.equal(await store.count(), 1);

      if (lifecycle === 'closed') await store.closeSale(post.id, post.manageKey);
      else now += 3 * DAY;
      assert.public.equal(await store.count(), 0);
      await assert.rejects(store.create(giveaway), { status: 503 });

      now = createdAt + 30 * DAY;
      await assert.rejects(store.create(giveaway), { status: 503 });
      await store.sweep();
      assert.public.equal((await store.read(post.id)).data, null);
      assert.public.equal((await store.read(legacy.id)).data, null);
      await store.create(giveaway);
      assert.public.equal(await store.count(), 1);
      await store.create(giveaway);
      await assert.rejects(store.create(giveaway), { status: 503 });
    });
  }
}
