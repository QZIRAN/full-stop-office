// Exhaustively combine up to three simultaneous filings across recovery states.
import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Ledger,processingLimit} from './office.mjs'
import {copies} from './flows.mjs'
const states=['new','timed-out','withdrawn','already-sent','started','missing-intent','failed']
const choices=['today','rest','inbox']
test('Every three-row mix recovers only live unstarted instructions, at most once',()=>{
 let cases=0
 for (const a of states) for (const b of states) for(const c of states){
  const db=new Ledger()
  try {
   const now=Date.now()
   const rows=[a,b,c].map((s,j)=>({s,j})).sort((x,y)=>Number(y.s==='timed-out')-Number(x.s==='timed-out'))
   const entries=rows.map(({s,j})=>{
    const choice=choices[j],key=randomUUID()
    const {id}=db.reserve(choice,key,false,now-(s==='timed-out'?processingLimit:0))
    assert.ok(id)
    if(s==='withdrawn'||s==='failed')db.write(id,s,'Done.',{},now)
    if(s==='started')db.write(id,'folder','Picked up.',{},now)
    if(s==='already-sent'||s==='missing-intent')db.forgetDispatch(id)
    return {s,j,id,key,choice}
   })
   db.prune(now)
   for(const {id,key,choice,s} of entries.reverse()){
    const orig=db.read(id)
    assert.equal(db.reserve(choice,key,true,now).status,200)
    assert.equal(db.reserve(choice,key,false,now).status,200)
    const current=db.claimRecovery(id,now)
    assert.equal(current,s==='new'?choice:undefined)
    if(current)assert.deepEqual(copies(id,current).map(x=>x.id),[1,2,3].map(i=>id+'-copy-'+i))
    assert.equal(db.claimRecovery(id,now),undefined)
    assert.deepEqual(db.read(id),orig)
    cases++
   }
   assert.equal(db.db.prepare('select count(*) n from admissions').get().n,3)
   assert.equal(db.db.prepare('select count(*) n from pending_dispatch').get().n,0)
  } finally {db.db.close()}
 }
 assert.equal(cases,1029)
})
test('Only within the processing window, including the final millisecond',()=>{
 const db=new Ledger()
 try {
  const now=Date.now()
  for(const age of [45001,45000,44999,1,0,-1]){
    const key=randomUUID()
    const r=db.reserve('rest',key,false,now-age)
    assert.ok(r.id)
    assert.equal(db.claimRecovery(r.id,now),age>=0&&age<processingLimit?'rest':undefined)
    assert.equal(db.claimRecovery(r.id,now),undefined)
  }
 }finally{db.db.close()}
})