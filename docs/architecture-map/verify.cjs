/* Architecture structure integrity checks; run with a repository root argument. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Daml comments can nest. Mask comments and strings before recognizing declarations.
function declarationText(code) {
  let masked = '', blockDepth = 0, lineComment = false, quoted = false;
  for (let i = 0; i < code.length; i++) {
    const char = code[i], pair = code.slice(i, i + 2);
    if (lineComment) {
      masked += char === '\n' ? '\n' : ' ';
      if (char === '\n') lineComment = false;
    } else if (blockDepth) {
      if (pair === '{-' || pair === '-}') {
        blockDepth += pair === '{-' ? 1 : -1;
        masked += '  ';
        i++;
      } else masked += char === '\n' ? '\n' : ' ';
    } else if (quoted) {
      masked += char === '\n' ? '\n' : ' ';
      if (char === '\\') {
        masked += code[++i] === '\n' ? '\n' : ' ';
      } else if (char === '"') quoted = false;
    } else if (pair === '--' || pair === '{-') {
      lineComment = pair === '--';
      blockDepth = pair === '{-' ? 1 : 0;
      masked += '  ';
      i++;
    } else if (char === '"') {
      quoted = true;
      masked += ' ';
    } else masked += char;
  }
  return masked;
}

function discoverTemplates(directory) {
  const templates = new Map();
  let modules = 0;
  function visit(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(file);
      } else if (entry.isFile() && entry.name.endsWith('.daml')) {
        modules++;
        let currentTemplate;
        for (const line of declarationText(fs.readFileSync(file, 'utf8')).split('\n')) {
          const template = /^template\s+([\w']+)\b/.exec(line);
          if (template) {
            const name = template[1];
            assert.ok(!templates.has(name), `Ambiguous template declaration: ${name}`);
            currentTemplate = new Map();
            templates.set(name, currentTemplate);
          } else if (/^\S/.test(line)) {
            currentTemplate = undefined;
          } else if (currentTemplate) {
            const choice = /^\s+(nonconsuming\s+)?choice\s+([\w']+)\s*:/.exec(line);
            if (choice) {
              assert.ok(!currentTemplate.has(choice[2]), `Duplicate choice declaration: ${choice[2]}`);
              currentTemplate.set(choice[2], { consuming: !choice[1] });
            }
          }
        }
      }
    }
  }
  visit(directory);
  return { templates, modules };
}

function verifyArchitectureModel(atlas, root) {
  const { nodes, choices, layers } = atlas;
  assert.ok(!('documentationSources' in atlas), 'Build-time documentation bindings in viewer content');
  const declarations = discoverTemplates(path.join(root, 'contracts/daml'));
  assert.equal(Object.keys(layers).length, 5);
  assert.equal(Object.keys(choices).length, 13);
  assert.equal(layers.contracts.nodes.length, 10);
  for (const node of Object.values(nodes)) {
    assert.ok(!('source' in node), `Source location in viewer node: ${node.id}`);
    assert.ok(!('documentation' in node), `Source documentation metadata in viewer node: ${node.id}`);
    if (node.exact) {
      assert.ok(declarations.templates.has(node.exact), `Missing template: ${node.exact}`);
      for (const id of node.choices) {
        assert.equal(choices[id]?.owner, node.id, `Choice listed by the wrong template: ${id}`);
      }
    }
  }
  for (const choice of Object.values(choices)) {
    assert.ok(!('source' in choice), `Source location in viewer choice: ${choice.id}`);
    const owner = nodes[choice.owner];
    assert.ok(owner?.exact, `Unknown template owner: ${choice.id}`);
    const declaration = declarations.templates.get(owner.exact).get(choice.id);
    assert.ok(declaration, `Missing choice or wrong template owner: ${choice.id} (${owner.exact})`);
    assert.equal(choice.consuming, declaration.consuming, `Choice consumption changed: ${choice.id}`);
    assert.ok(owner.choices.includes(choice.id), `Choice not listed by its template: ${choice.id}`);
  }
  // Every layer lists known nodes, and each node belongs to at most one layer.
  const owners = new Map();
  for (const [layerId, layer] of Object.entries(layers)) {
    for (const id of [...layer.nodes, ...layer.context]) {
      assert.ok(nodes[id], `Unknown node in layer ${layerId}: ${id}`);
    }
    for (const id of layer.nodes) {
      assert.ok(!owners.has(id), `Node in two layers: ${id} (${owners.get(id)}, ${layerId})`);
      owners.set(id, layerId);
      assert.equal(nodes[id].layer, layerId, `Layer prefix differs from its layer: ${id}`);
    }
  }
  const templates = Object.values(nodes).filter(node => node.exact).length;
  console.log(`PASS: ${Object.keys(layers).length} layers, ${Object.keys(nodes).length} nodes, ${templates} templates, ${Object.keys(choices).length} choices checked by name and owner, ${declarations.modules} Daml modules.`);
  console.log('Browser rendering, keyboard navigation and human readability require separate visual review.');
}
if (require.main === module) {
  const root = path.resolve(process.argv[2] || path.join(__dirname, '../..'));
  verifyArchitectureModel(require('./model.cjs'), root);
}
module.exports = { verifyArchitectureModel };
