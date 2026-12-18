// Applied only by the standalone baseline bundle, never by CRA or Electron.
module.exports = ({ types: t }) => {
  const counter = name => t.memberExpression(
    t.memberExpression(t.identifier('globalThis'), t.identifier('__mosaicBaselineCounters')),
    t.identifier(name),
  );
  const increment = name => t.expressionStatement(t.updateExpression('++', counter(name)));
  return { visitor: {
    VariableDeclarator(nodePath, state) {
      if (!state.filename.endsWith('OverviewMosaic.js')) return;
      const { id, init } = nodePath.node;
      if (!['Tile', 'TileRow'].includes(id.name) || !t.isCallExpression(init)) return;
      const component = init.arguments[0];
      if (t.isArrowFunctionExpression(component) && t.isBlockStatement(component.body)) {
        component.body.body.unshift(increment(id.name === 'Tile' ? 'tileRenders' : 'rowRenders'));
      }
    },
    CallExpression(nodePath, state) {
      if (!state.filename.endsWith('thumbnailUpdates.js') || !nodePath.parentPath.isExpressionStatement()) return;
      const { callee } = nodePath.node;
      if (!t.isMemberExpression(callee) || callee.object.name !== 'listeners') return;
      if (callee.property.name === 'add') {
        nodePath.parentPath.insertAfter([
          increment('subscriptions'), increment('activeSubscriptions'),
          t.expressionStatement(t.assignmentExpression('=', counter('peakSubscriptions'),
            t.callExpression(t.memberExpression(t.identifier('Math'), t.identifier('max')),
              [counter('peakSubscriptions'), counter('activeSubscriptions')]))),
        ]);
      } else if (callee.property.name === 'delete') {
        nodePath.parentPath.insertAfter(t.expressionStatement(t.updateExpression('--', counter('activeSubscriptions'))));
      }
    },
  } };
};
