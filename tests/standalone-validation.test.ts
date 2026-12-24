import { describe, it, expect } from 'vitest';
import { validateNotationDoc, isFileValidatableNotation } from '../src/validate-notation.js';
import { runRepoValidate } from '../src/repo-validate.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import yaml from 'js-yaml';
const provenance = {captured_by:'author',captured_on:'2026-01-01',setting:'Source observation'};
const envelope = {name:'Example', zone:'canon', admitted_at:'2026-01-01', admitted_by:'author', gate_checks:{uniqueness:'pass',consistency:'pass',completeness:'pass'}, valid_from:'2026-01-01', valid_to:null};
const examples: Record<string, Record<string, unknown>> = {
 organization:{...envelope,notation:'organization',id:'ORGANIZATION-1',mission:'Serve customers'},
 process:{...envelope,notation:'process',id:'PROCESS-1',goal:'A useful outcome',result:'Accepted output'},
 capability:{...envelope, notation:'capability',id:'CAPABILITY-V1',type:'domain'},
 product:{...envelope, notation:'product',id:'PRODUCT-1',type:'service'},
 role:{...envelope, notation:'role',id:'ROLE-1'},
 assessment:{...envelope,notation:'assessment',id:'ASSESSMENT-1',description:'Observed state',assesses:'DRIVER-1'},
 scenario:{...envelope,notation:'scenario',id:'SCENARIO-1',pursues:['GOAL-1'],arrives_at:'TARGET_STATE-1',steps:['ACTION-1']},
 draft:{notation:'draft',id:'DRAFT-1',zone:'field',admitted_at:'2026-01-01',admitted_by:'author',gate_checks:{provenance:'source recorded'},provenance,content:'Raw text'},
 observation:{notation:'observation',id:'OBSERVATION-1',zone:'field',admitted_at:'2026-01-01',admitted_by:'author',gate_checks:{provenance:'source recorded'},provenance,observations:'Raw text'},
};
describe('standalone published forms', () => {
 for (const [notation, doc] of Object.entries(examples)) {
  it(`${notation}: validates envelope and rejects missing admission`, () => {
   expect(isFileValidatableNotation(notation)).toBe(true);
   expect(validateNotationDoc(notation, doc).isValid).toBe(true);
   expect(validateNotationDoc(notation,{...doc,gate_checks:[]}).isValid).toBe(false);
   expect(validateNotationDoc(notation,{...doc,admitted_at:'2026-02-30'}).isValid).toBe(false);
  });
 }
 it('checks primitive-specific constraints and catalogue resolution', () => {
  for (const [notation, patch] of [['product',{type:'invalid'}],['capability',{current_maturity:3}],['assessment',{assesses:'ROLE-1'}],['assessment',{geographic_scope:['global','ge']}],['assessment',{geographic_scope:['GLOBAL','ge']}],['scenario',{steps:[]}],['scenario',{steps:['ROLE-1']}]] as const) expect(validateNotationDoc(notation,{...examples[notation],...patch}).isValid).toBe(false);
  expect(validateNotationDoc('assessment', examples.assessment,{catalog:{typeOf:()=>undefined}}).isValid).toBe(false);
  expect(validateNotationDoc('role',{...examples.role,unit:'ACTOR-1'},{catalog:{typeOf:()=> 'ACTOR'},documents:new Map([['ACTOR-1',{type:'person'}]])}).isValid).toBe(false);
 });
 it('keeps Field payload opaque and does not impose canonical lifecycle', () => {
  expect(validateNotationDoc('draft',{...examples.draft,content:{arbitrary:['source',1]}}).isValid).toBe(true);
  expect(validateNotationDoc('observation',{...examples.observation,source_quality:'invented'}).isValid).toBe(false);
 });
});
const history = {target:'CAPABILITY-V1',attribute_versions:{current_maturity:[{valid_from:'2026-01-01',value:3}]}};
const options = {documents:new Map([['CAPABILITY-V1',examples.capability]]),catalog:{typeOf:(id:string)=>id==='CAPABILITY-V1'?'CAPABILITY':undefined}};
describe('strict raw histories', () => {
 it('accepts values and explicit gaps, rejects malformed arrays, dates, entries and ranges', () => {
  expect(validateNotationDoc('history',history,options).isValid).toBe(true);
  for (const value of [null,1,5]) expect(validateNotationDoc('history',{...history,attribute_versions:{current_maturity:[{valid_from:'2026-01-01',value}]}},options).isValid).toBe(true);
  for (const entries of [42,[null],[{valid_from:'2026-01-01'}],[{valid_from:'2026-02-30',value:3}],[{valid_from:'2025-01-01',value:3}],[{valid_from:'2026-01-01',value:6}],[{valid_from:'2026-01-01',value:'3'}],[{valid_from:'2026-01-01',value:3},{valid_from:'2026-01-01',value:4}]]) expect(validateNotationDoc('history',{...history,attribute_versions:{current_maturity:entries}},options).isValid).toBe(false);
  expect(validateNotationDoc('history',{...history,attribute_versions:{unknown:[]}},options).isValid).toBe(false);
  expect(validateNotationDoc('history',{...history,target:'CAPABILITY-V2'},options).isValid).toBe(false);
 });
 it('reports missing target context as unvalidated rather than a full pass', () => {
  expect(validateNotationDoc('history',history).findings).toContainEqual(expect.objectContaining({ruleId:'NOTATION-SKIP-001'}));
 });
});
function repo(files:Record<string,string>) {
 const root=mkdtempSync(join(tmpdir(),'standalone-'));
 try { for(const [file,content] of Object.entries(files)){mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),content);} return runRepoValidate(root); }
 finally {rmSync(root,{recursive:true,force:true});}
}
describe('actual repository coverage dispatch', () => {
 it('checks transfer, nesting and temporal mutations through repository validation', () => {
  const crm='APPLICATION-CRM-1', ops='APPLICATION-OPERATIONS-1';
  const imp='APPLICATION_COMPONENT-IMPORT-1', parser='APPLICATION_COMPONENT-PARSER-1';
  const dedup='APPLICATION_COMPONENT-DEDUPLICATION-1';
  const elements = [crm,ops,imp,parser].map(id => ({...envelope,id,
   notation:id.startsWith('APPLICATION_COMPONENT-')?'application-component':'application'}));
  const edge = (id:string, from:string, to:string, valid_from='2026-01-01', valid_to:string|null=null) =>
   ({...envelope,notation:'relation',id,type:'composition',from,to,valid_from,valid_to});
  const baseline = [edge('REL-1',crm,imp,'2026-01-01','2026-04-15'),
   edge('REL-2',ops,imp,'2026-04-16'),edge('REL-3',imp,parser)];
  const run = (relations:Record<string,unknown>[], nodes:Record<string,unknown>[]=elements) => {
   const files:Record<string,string>={'transitrix.yaml':'methodology_version: 9.0.0\napplication_composition_contract: 1\n'};
   for(const d of nodes) files[`canon/elements/${d.id}.yaml`]=yaml.dump(d);
   for(const d of relations) files[`canon/relations/${d.id}.yaml`]=yaml.dump(d);
   return repo(files).canon;
  };
  expect(run(baseline)).toEqual([]);
  expect(run([...baseline,edge('REL-4',crm,dedup)],
   [...elements,{...envelope,id:dedup,notation:'application-component'}])).toEqual([]);
  for(const [start,witness,count] of [['2026-04-15','2026-04-15',2],['2026-04-17','2026-04-16',0]] as const) {
   const findings=run(baseline.map(d=>d.id==='REL-2'?{...d,valid_from:start}:d));
   const failure=findings.find(f=>f.message.includes(`actual ${count} parents`))!;
   expect(failure.ruleId).toBe('SCHEMA_INVALID');
   for(const value of [imp,'REL-1','REL-2',witness,'composition.parent_coverage']) expect(failure.message).toContain(value);
  }
  for(const target of ['APPLICATION_COMPONENT-MISSING-1',crm]) {
   expect(run([{...baseline[0],to:target},...baseline.slice(1)])).toContainEqual(
    expect.objectContaining({ruleId:'REL-002',message:expect.stringContaining(target)}));
  }
  expect(run(baseline,elements.map(d=>d.id===imp?{...d,valid_to:'2026-04-14'}:d))).toContainEqual(
   expect.objectContaining({ruleId:'REL-003',message:expect.stringContaining(imp)}));
  expect(run(baseline.filter(d=>d.id!=='REL-3')).some(f=>f.message.includes(parser)&&f.message.includes('2026-01-01'))).toBe(true);
  expect(run([...baseline,edge('REL-4',crm,imp)]).some(f=>f.message.includes('2 parents'))).toBe(true);
  const duplicate = run([...baseline, edge('REL-99', crm, imp, '2026-01-01', '2026-04-15')])
   .find(f => f.message.includes('actual 2 parents'));
  expect(duplicate).toMatchObject({ruleId:'SCHEMA_INVALID'});
  for (const value of [crm, imp, 'REL-1', 'REL-99', '2026-01-01', 'composition.parent_coverage']) {
   expect(duplicate!.message).toContain(value);
  }
  expect(duplicate!.message).not.toContain('REL-2');
  expect(run(baseline,elements.map(d=>d.id===crm?{...d,admission_state:'proposed'}:d)).some(f=>f.ruleId==='REL-002')).toBe(true);
  const parentless=baseline.filter(d=>d.id!=='REL-3');
  const { admitted_at, admitted_by, ...proposalEnvelope } = envelope;
  const proposal = {...proposalEnvelope, notation:'application-component', id:parser,
   admission_state:'proposed', proposed_at:'2026-01-01', proposed_by:'transitrix-studio',
   gate_checks:{uniqueness:'pending_review', consistency:'pending_review', completeness:'pending_review'}};
  const proposalResult = repo({
   'transitrix.yaml':'methodology_version: 9.0.0\napplication_composition_contract: 1\n',
   [`canon/elements/03_application/application-components/${parser}.yaml`]:yaml.dump(proposal),
  });
  expect(proposalResult.canon).toEqual([]);
  for (const bucket of [proposalResult.views, proposalResult.compliance, proposalResult.codex]) {
   expect(bucket.filter(f => f.severity === 'error')).toEqual([]);
  }
  expect(proposalResult.skipped).toEqual([]);
  expect(proposalResult.coverage).toMatchObject({discovered:1,read:1,validated:1,unvalidated:0,failed:0});
  expect(run(parentless,elements.map(d=>d.id===parser?{...d,status:'draft'}:d)).some(f=>f.message.includes('0 parents'))).toBe(true);
  const reversal=[edge('REL-1',crm,imp,'2026-01-01','2026-04-15'),
   edge('REL-2',imp,parser,'2026-01-01','2026-04-15'),
   edge('REL-3',crm,parser,'2026-04-16'),edge('REL-4',parser,imp,'2026-04-16')];
  expect(run(reversal)).toEqual([]);
  for (const [label, nodes, relations, code, witness, ids, rels] of [
   ['historical tail', elements.map(d=>d.id===imp?{...d,valid_from:null}:d), baseline, 'SCHEMA_INVALID', '0001-01-01', [imp], ['REL-1','REL-2']],
   ['future tail', elements, baseline.map(d=>d.id==='REL-2'?{...d,valid_to:'2027-01-01'}:d), 'SCHEMA_INVALID', '2027-01-02', [imp], ['REL-1','REL-2']],
   ['unbounded containment', elements, baseline.map(d=>d.id==='REL-1'?{...d,valid_from:null}:d), 'REL-003', '0001-01-01', [crm,imp], ['REL-1']],
   ['self link', elements, baseline.map(d=>d.id==='REL-3'?{...d,from:parser}:d), 'SCHEMA_INVALID', '2026-01-01', [parser], ['REL-3']],
  ] as const) {
   const findings = run([...relations], [...nodes]);
   const diagnostic = findings.find(f=>f.ruleId===code && f.message.includes(witness) && rels.every(id=>f.message.includes(id)));
   expect(diagnostic, label).toBeDefined();
   for (const id of ids) expect(diagnostic!.message, label).toContain(id);
  }
  const cycleNodes=[...elements,{...envelope,id:dedup,notation:'application-component'}];
  const cycleEdges=[edge('REL-20',imp,parser),edge('REL-21',parser,dedup),edge('REL-22',dedup,imp)];
  const cycle=run(cycleEdges,cycleNodes).find(f=>f.message.includes('expected acyclic ownership'))!;
  for(const value of [imp,parser,dedup,'REL-20','REL-21','REL-22','2026-01-01']) expect(cycle.message).toContain(value);
  const chain=Array.from({length:1100},(_,i)=>`APPLICATION_COMPONENT-DEEP-${i+1}`);
  const deepNodes=[elements[0],...chain.map(id=>({...envelope,id,notation:'application-component'}))];
  const deepEdges=chain.map((id,i)=>edge(`REL-DEEP-${i+1}`,i?chain[i-1]:crm,id));
  expect(run(deepEdges,deepNodes)).toEqual([]);
  const deepCycle=run(deepEdges.map((d,i)=>i?d:{...d,from:chain[chain.length-1]}),deepNodes)
   .find(f=>f.message.includes('expected acyclic ownership'))!;
  expect(deepCycle.message).toContain('2026-01-01');
  for(const id of chain) expect(deepCycle.message).toContain(id);
  for(const d of deepEdges) expect(deepCycle.message).toContain(d.id);
 }, 15_000); // Includes two 1,100-node filesystem-backed graph checks.

 it('dispatches candidate components and retains unsupported-version coverage', () => {
  const component = {...envelope, notation:'application-component', id:'APPLICATION_COMPONENT-IMPORT-1'};
  const file = 'canon/elements/03_application/application-components/APPLICATION_COMPONENT-IMPORT-1.yaml';
  const selected = {'transitrix.yaml':'methodology_version: 9.0.0\napplication_composition_contract: 1\n'};
  const good = repo({...selected, [file]:yaml.dump(component)});
  expect(good.coverage).toMatchObject({discovered:1, validated:1, unvalidated:0});
  expect(good.views.filter(f => f.severity === 'error')).toEqual([]);
  const bad = repo({...selected, [file]:yaml.dump({...component, parent:'APPLICATION-CRM-1'})});
  expect(bad.views).toContainEqual(expect.objectContaining({file, ruleId:'SCHEMA_INVALID', severity:'error'}));
  const unselected = repo({[file]:yaml.dump(component)});
  expect(unselected.coverage).toMatchObject({discovered:1, validated:0, unvalidated:1});
  expect(unselected.skipped).toContainEqual({file, notation:'application-component'});
  expect(unselected.views).toContainEqual(expect.objectContaining({file, ruleId:'NOTATION-SKIP-001'}));
 });
 it('isolates nested catalogues and independent validation runs', () => {
  const one = yaml.dump(examples.organization);
  const two = yaml.dump({...examples.organization,id:'ORGANIZATION-2'});
  const parent = repo({
   'canon/elements/one.yaml':one,
   'canon/child/transitrix.yaml':'methodology_version: "7.0.0"\n',
   'canon/child/canon/elements/two.yaml':two,
  });
  expect(parent.coverage).toMatchObject({discovered:1,read:1,validated:1,unvalidated:0,failed:0});
  expect(parent.coverage?.excluded).toContainEqual({path:'canon/child',reason:'independent catalogue (transitrix.yaml)'});
  expect(parent.views.filter(f=>f.severity==='error')).toEqual([]);
  for (const document of [one,two]) {
   const independent = repo({'canon/elements/organization.yaml':document});
   expect(independent.coverage).toMatchObject({discovered:1,read:1,validated:1,unvalidated:0,failed:0});
   expect(independent.views.filter(f=>f.severity==='error')).toEqual([]);
  }
 });
 it('checks organization field shapes without bypassing admission', () => {
  for (const patch of [{mission:null},{vision:42},{mission:[]},{aliases:'Example'},
   {aliases:['']},{name:''},{admitted_by:''},{gate_checks:{}},
   {valid_from:'2026-02-30'},{valid_to:'2025-12-31'}]) {
   expect(validateNotationDoc('organization',{...examples.organization,...patch}).isValid,JSON.stringify(patch)).toBe(false);
  }
  expect(validateNotationDoc('organization',{
   ...examples.organization, description:'Envelope description', aliases:['Alternative name'],
   mission:'', vision:'',
  }).isValid).toBe(true);
 });
 it('validates organization intent and inclusive windows', () => {
  expect(validateNotationDoc('organization',{...envelope,notation:'organization',id:'ORGANIZATION-1'}).findings).toContainEqual(expect.objectContaining({ruleId:'ORG-002'}));
  for (const intent of [{mission:'Mission'},{vision:'Vision'},{mission:'Mission',vision:'Vision'}]) {
   expect(validateNotationDoc('organization',{...envelope,notation:'organization',id:'ORGANIZATION-1',...intent}).isValid).toBe(true);
  }
  for (const [end,start,overlap] of [['2020-12-31','2020-12-31',true],['2020-12-31','2021-01-01',false],[null,'2040-01-01',true],['2040-12-31','2040-01-01',true]] as const) {
   const result = repo({
    'canon/elements/one.yaml':yaml.dump({...examples.organization,valid_from:'2019-01-01',valid_to:end}),
    'canon/elements/two.yaml':yaml.dump({...examples.organization,id:'ORGANIZATION-2',valid_from:start}),
   });
   expect(result.coverage).toMatchObject({discovered:2,read:2,validated:2,unvalidated:0,failed:0});
   expect(result.views.some(f=>f.ruleId==='ORG-001' && f.severity==='error')).toBe(overlap);
  }
 });
 it('dispatches headerless histories and standalone primitives; does not swallow invalid entries', () => {
  const files={'canon/elements/CAPABILITY-V1.yaml':yaml.dump(examples.capability),'canon/elements/CAPABILITY-V1.history.yaml':yaml.dump(history)};
  const good=repo(files);
  expect(good.coverage).toMatchObject({discovered:2,validated:2,unvalidated:0,failed:0});
  expect(good.views.filter(f=>f.severity==='error')).toEqual([]);
  const bad=repo({...files,'canon/elements/CAPABILITY-V1.history.yaml':yaml.dump({...history,attribute_versions:{current_maturity:[null]}})});
  expect(bad.views).toContainEqual(expect.objectContaining({ruleId:'SCHEMA_INVALID',severity:'error'}));
 });
 it('rejects duplicate Field IDs and reports unsupported provenance forms', () => {
  const result=repo({'field/one.yaml':yaml.dump(examples.draft),'field/two.yaml':yaml.dump(examples.draft)});
  expect(result.views).toContainEqual(expect.objectContaining({ruleId:'SCHEMA_INVALID',severity:'error'}));
  const unknown=repo({'field/one.yaml':yaml.dump({...examples.draft,provenance:{unknown:'source'}})});
  expect(unknown.coverage?.unvalidated).toBe(1);
  const prose=repo({'field/one.yaml':yaml.dump({...examples.draft,provenance:'Author observed source on a date'})});
  expect(prose.coverage?.unvalidated).toBe(1);
  expect(prose.views.filter(f=>f.severity==='error')).toEqual([]);
  expect(validateNotationDoc('draft',{...examples.draft,provenance:undefined}).isValid).toBe(false);
 });
 it('exempts colocated Codex archives only, and forbids their admission', () => {
  const result=repo({'codex/internal/sources/policy.txt':'Raw source','codex/external/ge/sources/law.txt':'Raw source','canon/sources/notes.md':'Raw notes','field/sources/notes.md':'Raw notes','codex/internal/sources/admitted.yaml':'zone: codex\nadmitted_by: author\n'});
  expect(result.coverage?.excluded).toHaveLength(3);
  expect(result.views.filter(f=>f.ruleId==='ZONE-001')).toHaveLength(2);
  expect(result.views).toContainEqual(expect.objectContaining({ruleId:'ADMIT-012',severity:'error'}));
 });
});


describe('canonical process coverage', () => {
 const process = {...examples.process, owner_role:'ROLE-1', capability:'CAPABILITY-V1', participants:['ROLE-1'], flow:{
  steps:[{id:'STEP-START-1',type:'startEvent',performed_by:'ROLE-1'},{id:'STEP-WORK-1',type:'task',name:'Work',performed_by:'ROLE-1'},{id:'STEP-END-1',type:'endEvent',performed_by:'ROLE-1'}],
  sequence:[{from:'STEP-START-1',to:'STEP-WORK-1'},{from:'STEP-WORK-1',to:'STEP-END-1'}],
 }};
 it('accepts metadata-only and behavioural definitions; rejects malformed published fields', () => {
  expect(validateNotationDoc('process',process).isValid).toBe(true);
  for(const patch of [{owner_role:'ACTOR-1'},{capability:'GOAL-1'},{participants:'ROLE-1'},{participants:['ROLE-1','ROLE-1']},{goal:4},{result:[]},{parent:'PROCESS-2'},{bpmn_file:'flow.bpmn'},{maturity:2},{flow:[]},{flow:{steps:[],sequence:[]}}, {flow:{...process.flow,sequence:[{from:'STEP-START-1',to:'STEP-MISSING-1'}]}}, {flow:{...process.flow,steps:[{id:'bad',type:'unknown',performed_by:'ROLE-2'}]}}, {flow:{...process.flow,steps:[...process.flow.steps,process.flow.steps[0]]}}]) {
   expect(validateNotationDoc('process',{...process,...patch}).isValid,JSON.stringify(patch)).toBe(false);
  }
 });
 it('executes repository field and reference validation without skipping PROCESS', () => {
  const files={'canon/elements/PROCESS-1.yaml':yaml.dump(process),'canon/elements/ROLE-1.yaml':yaml.dump(examples.role),'canon/elements/CAPABILITY-V1.yaml':yaml.dump(examples.capability)};
  const good=repo(files);
  expect(good.coverage).toMatchObject({discovered:3,read:3,validated:3,unvalidated:0,failed:0});
  expect(good.views.filter(f=>f.severity==='error')).toEqual([]);
  for(const patch of [{owner_role:'ROLE-MISSING-1'},{capability:'CAPABILITY-V9'},{participants:['ACTOR-MISSING-1']},{flow:{...process.flow,steps:[{...process.flow.steps[1],supported_by_application:'APPLICATION-MISSING-1'}]}}]) {
   const bad=repo({...files,'canon/elements/PROCESS-1.yaml':yaml.dump({...process,...patch})});
   expect(bad.views).toContainEqual(expect.objectContaining({ruleId:'SCHEMA_INVALID',severity:'error'}));
   expect(bad.coverage?.unvalidated).toBe(0);
  }
 });
});
