export class Vector3 {
  constructor(x?: number, y?: number, z?: number)
  x: number
  y: number
  z: number
  set(x: number, y: number, z: number): this
  lerpVectors(a: Vector3, b: Vector3, t: number): this
  applyMatrix4(matrix: Matrix4): this
}
export class Matrix4 {
  elements: number[]
  multiplyMatrices(a: Matrix4, b: Matrix4): this
  makePerspective(left: number, right: number, top: number, bottom: number, near: number, far: number): this
}
export class CatmullRomCurve3 {
  constructor(points: Vector3[], closed: boolean, type: 'catmullrom', tension: number)
  getPoint(t: number, target?: Vector3): Vector3
}

export class Object3D {
  position: Vector3
  scale: Vector3
  rotation: { x: number; y: number; z: number }
  matrixWorld: Matrix4
  add(...children: Object3D[]): this
  updateMatrixWorld(force?: boolean): void
}
export class OrthographicCamera extends Object3D {
  constructor(left: number, right: number, top: number, bottom: number, near: number, far: number)
  projectionMatrix: Matrix4
  matrixWorldInverse: Matrix4
}
