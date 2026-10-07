// Validate the authored architecture documentation and generate viewer content.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

function generateArchitectureModel({
  repoRoot = path.resolve(__dirname, '../..'),
  outputPath = path.join(repoRoot, 'frontend/src/features/docs/architecture/model.generated.json'),
  verify,
} = {}) {
  const modelPath = path.join(repoRoot, 'docs/architecture-map/model.cjs');
  delete require.cache[require.resolve(modelPath)];
  const model = require(modelPath);
  const validate = verify || require(path.join(repoRoot, 'docs/architecture-map/verify.cjs')).verifyArchitectureModel;
  if (typeof validate !== 'function') throw new Error('Architecture model validator must export verifyArchitectureModel(model, root).');
  validate(model, repoRoot);
  const serialized = `${JSON.stringify(model, null, 2)}\n`;
  const previous = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : undefined;
  if (previous !== serialized) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, serialized);
  }
  return {
    model,
    outputPath,
    sourcePaths: [modelPath],
  };
}

if (require.main === module) {
  generateArchitectureModel();
  console.log('Generated architecture viewer content from the documentation model.');
}

module.exports = { generateArchitectureModel };
