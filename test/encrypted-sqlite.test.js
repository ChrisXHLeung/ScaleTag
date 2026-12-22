import test from 'node:test';
import assert from './evidence.mjs';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteStore } from '../src/sqlite-store.js';
import { openDatabase } from '../src/database.js';

test('entire database is encrypted, shares transactions, and rejects missing/wrong keys', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'scaletag-encrypted-'));
 const previous = process.env.SCALETAG_ENCRYPTION_KEY;
 process.env.SCALETAG_ENCRYPTION_KEY = randomBytes(32).toString('hex');
 const a = new SQLiteStore(dir), b = new SQLiteStore(dir);
 t.after(async () => { a.close(); b.close(); if(previous === undefined) delete process.env.SCALETAG_ENCRYPTION_KEY; else process.env.SCALETAG_ENCRYPTION_KEY=previous; await rm(dir,{recursive:true,force:true}); });
 await a.init(); await b.init();
 assert.public.equal(a.db.pragma('secure_delete', { simple: true }), 1);
 const p = await a.create({title:'Sensitive database content',options:['A','B'],description:'',signature:'',images:[],location:{latitude:43,longitude:-79},mapVisible:true});
 await Promise.all(Array.from({length:10},(_,i)=>(i%2?a:b).vote(p.id,`v${i}`,1)));
 assert.public.equal((await b.get(p.id)).totalVotes,10);
 const file=join(dir,'scaletag.sqlite');
 const raw=await readFile(file);
 assert.ok(!raw.includes(Buffer.from('SQLite format 3')));
 assert.ok(!raw.includes(Buffer.from('Sensitive database content')));
 assert.throws(()=>openDatabase(file,{key:''}));
 assert.throws(()=>openDatabase(file,{key:randomBytes(32).toString('hex')}));
});

test('production refuses plaintext SQLite fallback while preserving dev/test and explicit plaintext migration override', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'scaletag-prod-key-'));
 const prevNodeEnv = process.env.NODE_ENV;
 const prevKey = process.env.SCALETAG_ENCRYPTION_KEY;
 t.after(async () => {
  if (prevNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prevNodeEnv;
  if (prevKey === undefined) delete process.env.SCALETAG_ENCRYPTION_KEY; else process.env.SCALETAG_ENCRYPTION_KEY = prevKey;
  await rm(dir, { recursive: true, force: true });
 });

 // Non-production without a key still works for local dev/tests.
 process.env.NODE_ENV = 'test';
 delete process.env.SCALETAG_ENCRYPTION_KEY;
 const devFile = join(dir, 'dev.sqlite');
 const devDb = openDatabase(devFile);
 devDb.exec('CREATE TABLE items(id INTEGER PRIMARY KEY)');
 devDb.close();
 assert.ok((await readFile(devFile)).includes(Buffer.from('SQLite format 3')));

 // Production with missing or empty SCALETAG_ENCRYPTION_KEY must refuse without creating a plaintext file.
 process.env.NODE_ENV = 'production';
 delete process.env.SCALETAG_ENCRYPTION_KEY;
 const prodMissing = join(dir, 'prod-missing.sqlite');
 assert.throws(() => openDatabase(prodMissing), /SCALETAG_ENCRYPTION_KEY/);
 assert.public.equal(existsSync(prodMissing), false);

 process.env.SCALETAG_ENCRYPTION_KEY = '';
 const prodEmpty = join(dir, 'prod-empty.sqlite');
 assert.throws(() => openDatabase(prodEmpty), /SCALETAG_ENCRYPTION_KEY/);
 assert.public.equal(existsSync(prodEmpty), false);

 // Explicit { key: '' } override still works in production for offline --plaintext-source migration.
 const migrationDb = openDatabase(devFile, { readonly: true, fileMustExist: true, key: '' });
 assert.public.equal(migrationDb.prepare('SELECT count(*) AS c FROM items').get().c, 0);
 migrationDb.close();

 // Production with valid key opens encrypted database cleanly.
 process.env.SCALETAG_ENCRYPTION_KEY = randomBytes(32).toString('hex');
 const prodEncrypted = join(dir, 'prod-encrypted.sqlite');
 const encDb = openDatabase(prodEncrypted);
 encDb.exec("CREATE TABLE t(v TEXT); INSERT INTO t VALUES('secret')");
 encDb.close();
 const raw = await readFile(prodEncrypted);
 assert.ok(!raw.includes(Buffer.from('SQLite format 3')));
 assert.ok(!raw.includes(Buffer.from('secret')));

 // server.js fails fast in production when SCALETAG_ENCRYPTION_KEY is missing or malformed.
 const serverDir = join(dir, 'server-data');
 const baseEnv = {
  PATH: process.env.PATH,
  NODE_ENV: 'production',
  PUBLIC_ORIGIN: 'https://scaletag.test',
  DATA_DIR: serverDir,
  STORAGE_BACKEND: 'sqlite',
 };
 const missingKeyRun = spawnSync(process.execPath, ['src/server.js'], { env: baseEnv, encoding: 'utf8' });
 assert.public.notEqual(missingKeyRun.status, 0);
 assert.match(missingKeyRun.stderr, /SCALETAG_ENCRYPTION_KEY/);
 assert.public.equal(existsSync(serverDir), false);

 const badKeyRun = spawnSync(process.execPath, ['src/server.js'], {
  env: { ...baseEnv, SCALETAG_ENCRYPTION_KEY: 'not-a-valid-hex-key' },
  encoding: 'utf8',
 });
 assert.public.notEqual(badKeyRun.status, 0);
 assert.match(badKeyRun.stderr, /64 hexadecimal/);
 assert.public.equal(existsSync(serverDir), false);
});

test('SQLiteStore enables PRAGMA secure_delete=ON', async t => {
 const dir = await mkdtemp(join(tmpdir(), 'scaletag-secure-delete-'));
 const store = new SQLiteStore(dir);
 t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
 await store.init();
 assert.public.equal(store.db.pragma('secure_delete', { simple: true }), 1);
});


test('offline conversion and encrypted export/restore preserve records', async t => {
 const {execFileSync}=await import('node:child_process');
 const dir=await mkdtemp(join(tmpdir(),'scaletag-migrate-'));
 t.after(()=>rm(dir,{recursive:true,force:true}));
 const file=join(dir,'scaletag.sqlite');
 const db=openDatabase(file,{key:''});
 db.exec(`CREATE TABLE posts(id TEXT PRIMARY KEY,document TEXT NOT NULL,created_at INTEGER,ends_at INTEGER,delete_at INTEGER); CREATE TABLE metadata(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE rate_limits(key TEXT PRIMARY KEY,start INTEGER,count INTEGER);`);
 db.prepare('INSERT INTO posts VALUES(?,?,?,?,?)').run('a'.repeat(24),JSON.stringify({id:'a'.repeat(24),type:'sale',title:'Migration secret',images:['data:image/jpeg;base64,cHJpdmF0ZS1pbWFnZS1ieXRlcw=='],replies:[{name:'Buyer',amount:'CAD 40',email:'private@example.com'}]}),1,2,3);db.close();
 const env={...process.env,DATA_DIR:dir,SCALETAG_ENCRYPTION_KEY:randomBytes(32).toString('hex')};
 const run=(script,args=[],input)=>execFileSync(process.execPath,[script,...args],{env,input,encoding:'utf8'});
 const initial=run('src/encrypted-backup.js',['--plaintext-source']);
 assert.ok(!initial.includes('Migration secret'));
 run('src/encrypted-backup.js',['--verify'],initial);
 run('src/encrypt-database.js');
 run('src/encrypt-database.js');
 assert.ok(!(await readFile(file)).includes(Buffer.from('Migration secret')));
 const encrypted=run('src/encrypted-backup.js');
 run('src/encrypted-backup.js',['--verify'],encrypted);
 const target=join(dir,'restored.sqlite');
 run('src/restore-encrypted-backup.js',[target],encrypted);
 const restored=openDatabase(target,{key:env.SCALETAG_ENCRYPTION_KEY});
 const document=JSON.parse(restored.prepare('SELECT document FROM posts').get().document);
 assert.equal(document.title,'Migration secret');
 assert.public.deepEqual(document.images,['data:image/jpeg;base64,cHJpdmF0ZS1pbWFnZS1ieXRlcw==']);
 assert.equal(document.replies[0].email,'private@example.com');
 assert.ok(!encrypted.includes('private@example.com'));
 assert.ok(!encrypted.includes('cHJpdmF0ZS1pbWFnZS1ieXRlcw=='));
 restored.close();
});
