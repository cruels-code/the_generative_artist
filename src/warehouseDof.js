/**
 * Direct full-resolution scene renderer (warehouse DOF blur disabled).
 */
export function createWarehouseDofRenderer(renderer) {
  function render(scene, camera) {
    renderer.render(scene, camera);
  }

  function dispose() {}

  return { render, dispose };
}
