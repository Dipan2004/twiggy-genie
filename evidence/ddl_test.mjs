import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
const sql = fs.readFileSync(process.argv[2],'utf8');
const db = new PGlite();
let pass=0, fail=0;
const ok=(n,c,d='')=>{ (c?pass++:fail++); console.log((c?'PASS ':'FAIL ')+n+(d?'  '+d:'')); };
const throws=async(n,f,code)=>{ try{ await f(); ok(n,false,'did not throw'); }catch(e){ ok(n, !code||e.code===code, `${e.code||''} ${String(e.message).slice(0,70)}`);} };
console.log('server:', (await db.query('select version()')).rows[0].version.slice(0,40));
await db.exec(sql); ok('DDL executes', true);
const t=(await db.query(`select count(*)::int n from information_schema.tables where table_schema='public'`)).rows[0].n; ok('tables created',t===21,`n=${t}`);
// fixtures
await db.exec(`
 insert into restaurants values ('R001','A','Bengaluru','SI','d',12.9,77.6,4.5,'10:00-23:00',true,2),('R002','B','Bengaluru','SI','d',12.95,77.6,4.0,'10:00-23:00',true,2);
 insert into dishes(id,restaurant_id,name,base_name,veg_type,jain_friendly,spice_level,price_inr,prep_minutes,rating,allergens_declared,allergens_present,allergens_covered,ontology_version) values
 ('D0001','R001','Dosa','Dosa','veg',false,0,100,10,4.1,'{}','{}','{dairy,fish}','v1'),
 ('D0002','R001','Dosa','Dosa','veg',false,3,120,12,4.1,'{}','{}','{dairy,fish}','v1'),
 ('D0003','R002','Fish Fry','Fish Fry','nonveg',false,3,200,15,4.1,'{}','{fish}','{dairy,fish}','v1');
 insert into users(id,email,diet,delivery_address) values ('00000000-0000-0000-0000-000000000001','A@x.com','veg','1 MG Road'),('00000000-0000-0000-0000-000000000002','b@x.com','any','2 MG Road');
`);
const U1='00000000-0000-0000-0000-000000000001';
// constraints
await throws('PRESENT ⊄ COVERED rejected', ()=>db.exec(`insert into dishes(id,restaurant_id,name,base_name,veg_type,jain_friendly,spice_level,price_inr,prep_minutes,rating,allergens_declared,allergens_present,allergens_covered,ontology_version) values('D0009','R001','x','x','veg',false,1,10,1,1,'{}','{sesame}','{dairy}','v1')`),'23514');
await throws('declared ⊄ present rejected', ()=>db.exec(`insert into dishes(id,restaurant_id,name,base_name,veg_type,jain_friendly,spice_level,price_inr,prep_minutes,rating,allergens_declared,allergens_present,allergens_covered,ontology_version) values('D0010','R001','x','x','veg',false,1,10,1,1,'{dairy}','{}','{dairy}','v1')`),'23514');
await throws('spice 6 rejected', ()=>db.exec(`update dishes set spice_level=6 where id='D0001'`),'23514');
await throws('duplicate email (case-insens) rejected', ()=>db.exec(`insert into users(email,delivery_address) values('a@X.COM','3 MG Road')`),'23505');
// cart + group PK
const cart=(await db.query(`insert into carts(user_id) values($1) returning id`,[U1])).rows[0].id;
await throws('2nd OPEN cart for same user rejected', ()=>db.query(`insert into carts(user_id) values($1)`,[U1]),'23505');
await throws('line before cart.restaurant_id set rejected (FK)', ()=>db.query(`insert into cart_lines(cart_id,dish_id,restaurant_id,qty) values($1,'D0001','R001',1)`,[cart]),'23503');
await db.query(`update carts set restaurant_id='R001' where id=$1`,[cart]);
await db.query(`insert into cart_lines(cart_id,dish_id,restaurant_id,qty) values($1,'D0001','R001',1)`,[cart]);
await db.query(`insert into cart_lines(cart_id,dish_id,beneficiary_key,restaurant_id,qty) values($1,'D0001','priya','R001',2)`,[cart]);
ok('same dish for self AND priya allowed (group PK works)', (await db.query(`select count(*)::int n from cart_lines where cart_id=$1`,[cart])).rows[0].n===2);
await throws('duplicate (cart,dish,self) rejected', ()=>db.query(`insert into cart_lines(cart_id,dish_id,restaurant_id,qty) values($1,'D0001','R001',1)`,[cart]),'23505');
await throws('cross-restaurant dish rejected by DB (D0003 is R002)', ()=>db.query(`insert into cart_lines(cart_id,dish_id,restaurant_id,qty) values($1,'D0003','R001',1)`,[cart]),'23503');
await throws('line with wrong restaurant_id for dish rejected', ()=>db.query(`insert into cart_lines(cart_id,dish_id,restaurant_id,qty) values($1,'D0003','R002',1)`,[cart]),'23503');
await throws('cannot change cart restaurant while lines exist', ()=>db.query(`update carts set restaurant_id='R002' where id=$1`,[cart]),'23503');
await throws('qty 21 rejected', ()=>db.query(`update cart_lines set qty=21 where cart_id=$1 and beneficiary_key='self'`,[cart]),'23514');
let v=(await db.query(`select version from carts where id=$1`,[cart])).rows[0].version;
ok('trigger bumped version on line inserts', v===3, `version=${v}`);
await db.query(`update carts set order_cap_inr=500 where id=$1`,[cart]);
let v2=(await db.query(`select version,cap_set_at is not null s from carts where id=$1`,[cart])).rows[0];
ok('cap change bumps version + stamps cap_set_at', v2.version===v+1 && v2.s, JSON.stringify(v2));
// request dedup
await db.query(`insert into cart_requests(cart_id,request_id) values($1,'req-00000001')`,[cart]);
await throws('duplicate request_id rejected (dedup)', ()=>db.query(`insert into cart_requests(cart_id,request_id) values($1,'req-00000001')`,[cart]),'23505');
// preview + CAS
const mkPrev=async(ver,expr='now() + interval \'5 minutes\'')=>(await db.query(`insert into order_previews(token_hash,user_id,cart_id,cart_version,fingerprint,snapshot,total_inr,expires_at) values(gen_random_bytes(16),$1,$2,$3,'\\x00','{}',320,${expr}) returning id`.replace('gen_random_bytes(16)',`decode(md5(random()::text),'hex')`),[U1,cart,ver])).rows[0].id;
const p1=await mkPrev(v2.version);
await throws('2nd ACTIVE preview for same cart rejected (must supersede first)', ()=>mkPrev(v2.version),'23505');
const CAS=`update order_previews set status='CONSUMED', consumed_at=now() where id=$1 and user_id=$2 and status='ACTIVE' and expires_at>now() returning id`;
const a=await db.query(CAS,[p1,U1]); ok('CAS #1 wins (1 row)', a.rows.length===1);
const b=await db.query(CAS,[p1,U1]); ok('CAS #2 loses (0 rows)', b.rows.length===0);
const c=await db.query(CAS,[p1,'00000000-0000-0000-0000-000000000002']); ok('CAS by another user matches nothing', c.rows.length===0);
// expired preview
await db.query(`update order_previews set status='EXPIRED' where id=$1 and false`,[p1]);
const p2=await mkPrev(v2.version);
await db.query(`update order_previews set created_at=now()-interval '10 minutes', expires_at=now()-interval '5 minutes' where id=$1`,[p2]);
ok('CAS on expired preview matches nothing', (await db.query(CAS,[p2,U1])).rows.length===0);
await db.query(`update order_previews set status='EXPIRED' where id=$1`,[p2]);
// order uniqueness backstop
const ins=(pid)=>db.query(`insert into orders(user_id,restaurant_id,preview_id,total_inr,eta_minutes,eta_basis) values($1,'R001',$2,320,25,'{}') returning id`,[U1,pid]);
const o1=(await ins(p1)).rows[0].id; ok('order inserted for consumed preview', !!o1);
await throws('2nd order for same preview rejected (UNIQUE backstop)', ()=>ins(p1),'23505');
await throws('delivery_fee != 0 rejected in v1', ()=>db.query(`update orders set delivery_fee_inr=30 where id=$1`,[o1]),'23514');
// rollback: CAS + order in txn, then fail → preview back to ACTIVE
const p3=await mkPrev(v2.version);
try{ await db.transaction(async tx=>{ const r=await tx.query(CAS,[p3,U1]); if(r.rows.length!==1) throw new Error('cas'); await tx.query(`insert into orders(user_id,restaurant_id,preview_id,total_inr,eta_minutes,eta_basis) values($1,'R001',$2,320,0,'{}')`,[U1,p3]); }); ok('forced failure rolled back',false);}catch(e){ ok('forced failure (eta=0 check) aborts txn', e.code==='23514', e.code); }
ok('preview still ACTIVE + no order after rollback', (await db.query(`select (select status from order_previews where id=$1) s,(select count(*)::int from orders where preview_id=$1) n`,[p3])).rows.map(r=>r.s==='ACTIVE'&&r.n===0)[0]);
const a3=await db.query(CAS,[p3,U1]); ok('retry after rollback succeeds', a3.rows.length===1);
// events idempotent
await db.query(`insert into order_events values($1,'PLACED',now()) on conflict do nothing`,[o1]);
await db.query(`insert into order_events values($1,'PLACED',now()) on conflict do nothing`,[o1]);
ok('order_events idempotent', (await db.query(`select count(*)::int n from order_events where order_id=$1`,[o1])).rows[0].n===1);
// token tables
await throws('api_tokens bad kind rejected', ()=>db.query(`insert into api_tokens(user_id,kind,token_hash,expires_at) values($1,'web',decode('01','hex'),now())`,[U1]),'23514');
await db.query(`insert into api_tokens(user_id,kind,token_hash,expires_at) values($1,'eval',decode('02','hex'),now()+interval '72 hours')`,[U1]);
await throws('duplicate token_hash rejected', ()=>db.query(`insert into api_tokens(user_id,kind,token_hash,expires_at) values($1,'mcp',decode('02','hex'),now()+interval '1 hour')`,[U1]),'23505');
// atomic rate limit upsert
const rl=()=>db.query(`insert into rate_limits(key,window_start,hits) values('ip:1',date_trunc('minute',now()),1) on conflict (key,window_start) do update set hits=rate_limits.hits+1 returning hits`);
await rl(); await rl(); ok('rate-limit upsert increments', (await rl()).rows[0].hits===3);
// profile: delivery_address + diet vocabulary
await db.query(`update users set delivery_address='12 MG Road, Bengaluru 560001' where id=$1`,[U1]);
ok('human delivery_address updated and stored', (await db.query(`select delivery_address a from users where id=$1`,[U1])).rows[0].a==='12 MG Road, Bengaluru 560001');
await throws('human user without delivery_address rejected', ()=>db.query(`insert into users(email,diet) values('no-address@x.com','veg')`),'23514');
await throws('human cannot clear delivery_address to NULL', ()=>db.query(`update users set delivery_address=NULL where id=$1`,[U1]),'23514');
await throws('whitespace-only delivery_address rejected', ()=>db.query(`update users set delivery_address=$2 where id=$1`,[U1,' \t\n ']),'23514');
const evalUser=(await db.query(`insert into users(is_eval,diet,allergens,city,budget_inr) values(true,'veg','{peanut}','Bengaluru',500) returning delivery_address,is_eval`)).rows[0];
ok('eval profile without address stores NULL', evalUser.is_eval===true && evalUser.delivery_address===null);
const evalNull=(await db.query(`insert into users(is_eval,diet,delivery_address) values(true,'jain',NULL) returning delivery_address`)).rows[0];
ok('eval profile with explicit NULL address accepted', evalNull.delivery_address===null);
const evalAddress=(await db.query(`insert into users(is_eval,diet,delivery_address) values(true,'eggetarian','12 MG Road') returning delivery_address`)).rows[0];
ok('eval profile with optional supplied address stores it', evalAddress.delivery_address==='12 MG Road');
await throws('empty delivery_address rejected', ()=>db.query(`update users set delivery_address='' where id=$1`,[U1]),'23514');
await throws('delivery_address > 300 chars rejected', ()=>db.query(`update users set delivery_address=$2 where id=$1`,[U1,'x'.repeat(301)]),'23514');
await db.query(`update users set diet='eggetarian' where id=$1`,[U1]); await db.query(`update users set diet='veg' where id=$1`,[U1]);
await throws("diet 'egg' (old value) rejected; brief value is 'eggetarian'", ()=>db.query(`update users set diet='egg' where id=$1`,[U1]),'23514');
await db.query(`update orders set delivery_address='12 MG Road' where id=$1`,[o1]);
ok('orders.delivery_address snapshot column present', (await db.query(`select delivery_address a from orders where id=$1`,[o1])).rows[0].a==='12 MG Road');
await db.query(`update users set delivery_address='34 MG Road' where id=$1`,[U1]);
ok('profile address change preserves existing order address snapshot', (await db.query(`select delivery_address a from orders where id=$1`,[o1])).rows[0].a==='12 MG Road');
// tool_audit
await db.query(`insert into tool_audit(user_id,tool,args_hash,outcome,latency_ms) values($1,'get_menu',decode('aa','hex'),'ok',12)`,[U1]);
await throws('tool_audit unknown tool rejected', ()=>db.query(`insert into tool_audit(user_id,tool,args_hash,outcome,latency_ms) values($1,'drop_tables',decode('aa','hex'),'ok',1)`,[U1]),'23514');
await throws('tool_audit error without error_code rejected', ()=>db.query(`insert into tool_audit(user_id,tool,args_hash,outcome,latency_ms) values($1,'place_order',decode('aa','hex'),'error',1)`,[U1]),'23514');
await throws('tool_audit ok with error_code rejected', ()=>db.query(`insert into tool_audit(user_id,tool,args_hash,outcome,error_code,latency_ms) values($1,'place_order',decode('aa','hex'),'ok','X',1)`,[U1]),'23514');
await db.query(`insert into tool_audit(user_id,tool,args_hash,outcome,error_code,latency_ms) values($1,'place_order',decode('bb','hex'),'error','CART_CHANGED',30)`,[U1]);
const pc=(await db.query(`select percentile_cont(0.5) within group (order by latency_ms) p50, count(*)::int n from tool_audit`)).rows[0]; ok('tool_audit supports p50 metric query', pc.n===2 && pc.p50===21, JSON.stringify(pc));
// cascade: delete user removes cart/lines/sessions
console.log(`\nSUMMARY ${pass} passed, ${fail} failed`); process.exit(fail?1:0);
