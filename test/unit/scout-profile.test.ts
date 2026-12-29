import {test} from 'node:test';
import assert from 'node:assert/strict';
import {scoutProfile} from '../../src/runs/shared/scout-profile.ts';
import {resolveEffectiveSubagentModel} from '../../src/runs/shared/model-fallback.ts';
const parent={provider:'qwen4',id:'qwen4-192k'};
const agent={name:'scout',model:'qwen4/qwen4-subagent-256k'};
const target='qwen4/qwen4-192k';
const models=[{...parent,fullId:target,contextWindow:196608,reasoning:true}];
test('fresh stock scout resolves through the real model selector',()=>{
 const profile=scoutProfile(agent,{},parent,models);
 assert.equal(resolveEffectiveSubagentModel(undefined,profile,parent,models),target);
});
test('honor model and lifecycle boundaries',()=>{
 for(const params of [{model:agent.model},{action:'resume'},{workflowScript:'x'},{modelOrigin:'configured'}])
  assert.equal(scoutProfile(agent,params,parent,models),agent.model);
 for(const id of ['qwen4-swift','qwen4-64k','qwen4-subagents-200k'])
  assert.equal(scoutProfile(agent,{}, {...parent,id},models),agent.model);
 assert.equal(scoutProfile(agent,{},parent,[]),agent.model);
 assert.equal(scoutProfile({...agent,name:'worker'}, {},parent,models),agent.model);
});
