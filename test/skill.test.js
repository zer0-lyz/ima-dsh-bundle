import { test } from 'node:test';
import assert from 'node:assert/strict';
import { apply } from '../index.js';

// 模拟最小 ctx：只关心 skills.register / tools.register / effect 生命周期。
function mockContext({ withSkills = true } = {}) {
  const registered = [];
  const tools = [];
  const disposers = [];
  const effects = [];
  const warnings = [];
  const skills = {
    register(skill) {
      registered.push(skill);
      const dispose = () => {
        const index = registered.indexOf(skill);
        if (index >= 0) registered.splice(index, 1);
      };
      disposers.push(dispose);
      return dispose;
    },
  };
  const ctx = {
    get: name => (name === 'skills' && withSkills ? skills : name === 'connection' ? { fetch: { register: () => () => {} } } : undefined),
    logger: { warn: message => warnings.push(String(message)) },
    effect(fn) {
      effects.push(fn);
      const dispose = fn();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    tools: { register: tool => tools.push(tool) },
  };
  return { ctx, registered, tools, warnings, runEffects: () => { for (const effect of [...effects]) effect(); }, disposeAll: () => { for (const dispose of disposers.splice(0)) dispose(); } };
}

test('plugin registers the bundled skill as a runtime skill', () => {
  const harness = mockContext();
  apply(harness.ctx);
  harness.runEffects();
  const skill = harness.registered.find(item => item && item.name === 'ima-knowledge-rag');
  assert.ok(skill, 'bundled skill is registered');
  assert.equal(skill.source, 'bundled');
  assert.ok(skill.description, 'frontmatter description is kept');
  assert.match(skill.content, /# IMA 知识库问答/);
  assert.doesNotMatch(skill.content, /^---/, 'frontmatter is stripped from the body');
  harness.disposeAll();
  assert.ok(!harness.registered.some(item => item && item.name === 'ima-knowledge-rag'), 'disposer removes the runtime skill');
});

test('skill registration tolerates a missing skills service', () => {
  const harness = mockContext({ withSkills: false });
  apply(harness.ctx);
  harness.runEffects();
  assert.equal(harness.registered.length, 0);
  assert.ok(harness.tools.length > 0, 'the rest of the plugin still applies');
});
