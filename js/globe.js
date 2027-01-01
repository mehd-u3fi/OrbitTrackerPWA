// The 3D globe: a WebGL Earth with a day/night terminator, the satellite
// cloud, the selected object's orbit and pass markers, and the star shell.

const M4 = {
  perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2);
    const rangeInv = 1 / (near - far);
    return new Float32Array([
      f / aspect, 0, 0, 0,
      0, f, 0, 0,
      0, 0, (near + far) * rangeInv, -1,
      0, 0, near * far * rangeInv * 2, 0
    ]);
  },
  lookAt(eye, center, up) {
    const [ex, ey, ez] = eye;
    const [cx, cy, cz] = center;
    let zx = ex - cx, zy = ey - cy, zz = ez - cz;
    let len = Math.hypot(zx, zy, zz) || 1;
    zx /= len; zy /= len; zz /= len;
    let xx = up[1] * zz - up[2] * zy;
    let xy = up[2] * zx - up[0] * zz;
    let xz = up[0] * zy - up[1] * zx;
    len = Math.hypot(xx, xy, xz) || 1;
    xx /= len; xy /= len; xz /= len;
    const yx = zy * xz - zz * xy;
    const yy = zz * xx - zx * xz;
    const yz = zx * xy - zy * xx;
    return new Float32Array([
      xx, yx, zx, 0,
      xy, yy, zy, 0,
      xz, yz, zz, 0,
      -(xx * ex + xy * ey + xz * ez),
      -(yx * ex + yy * ey + yz * ez),
      -(zx * ex + zy * ey + zz * ez),
      1
    ]);
  },
  multiply(a, b) {
    const out = new Float32Array(16);
    for (let c = 0; c < 4; c += 1) {
      for (let r = 0; r < 4; r += 1) {
        out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
      }
    }
    return out;
  },
  project(mvp, point) {
    const [x, y, z] = point;
    const xw = mvp[0] * x + mvp[4] * y + mvp[8] * z + mvp[12];
    const yw = mvp[1] * x + mvp[5] * y + mvp[9] * z + mvp[13];
    const ww = mvp[3] * x + mvp[7] * y + mvp[11] * z + mvp[15];
    if (ww <= 0) return null;
    return { x: xw / ww, y: yw / ww, z: (mvp[2] * x + mvp[6] * y + mvp[10] * z + mvp[14]) / ww };
  }
};

const SPHERE_VS = `
attribute vec3 aPos;
attribute vec3 aNormal;
attribute vec2 aUV;
uniform mat4 uMVP;
varying vec3 vNormal;
varying vec2 vUV;
void main() {
  vNormal = aNormal;
  vUV = aUV;
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;

const SPHERE_FS = `
precision mediump float;
uniform sampler2D uTex;
uniform vec3 uSun;
varying vec3 vNormal;
varying vec2 vUV;
void main() {
  vec3 n = normalize(vNormal);
  float light = dot(n, normalize(uSun));
  float day = smoothstep(-0.14, 0.16, light);
  vec3 tex = texture2D(uTex, vUV).rgb;
  vec3 night = tex * vec3(0.10, 0.13, 0.21) + vec3(0.01, 0.014, 0.024);
  vec3 lit = tex * (0.35 + 0.75 * max(light, 0.0));
  vec3 color = mix(night, lit, day);
  gl_FragColor = vec4(color, 1.0);
}`;

const POINT_VS = `
attribute vec3 aPos;
attribute vec4 aColor;
attribute float aSize;
uniform mat4 uMVP;
uniform float uScale;
varying vec4 vColor;
void main() {
  vColor = aColor;
  gl_PointSize = aSize * uScale;
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;

const POINT_FS = `
precision mediump float;
varying vec4 vColor;
void main() {
  vec2 offset = gl_PointCoord - vec2(0.5);
  float d = length(offset);
  if (d > 0.5) discard;
  float edge = smoothstep(0.5, 0.3, d);
  gl_FragColor = vec4(vColor.rgb, vColor.a * edge);
}`;

const LINE_VS = `
attribute vec3 aPos;
uniform mat4 uMVP;
void main() {
  gl_Position = uMVP * vec4(aPos, 1.0);
}`;

const LINE_FS = `
precision mediump float;
uniform vec4 uColor;
void main() {
  gl_FragColor = uColor;
}`;

function compile(gl, type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || 'shader compile failed');
  }
  return shader;
}

function makeProgram(gl, vs, fs) {
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || 'program link failed');
  }
  return program;
}

function buildSphere(segments = 72, rings = 36) {
  const positions = [];
  const normals = [];
  const uvs = [];
  const indices = [];
  for (let latIndex = 0; latIndex <= rings; latIndex += 1) {
    const lat = Math.PI / 2 - (latIndex / rings) * Math.PI;
    const cosLat = Math.cos(lat);
    const sinLat = Math.sin(lat);
    for (let lonIndex = 0; lonIndex <= segments; lonIndex += 1) {
      const lon = -Math.PI + (lonIndex / segments) * Math.PI * 2;
      // Earth-fixed unit vector (x, y, z) mapped to scene space (x, z, -y).
      const ex = cosLat * Math.cos(lon);
      const ey = cosLat * Math.sin(lon);
      const ez = sinLat;
      positions.push(ex, ez, -ey);
      normals.push(ex, ez, -ey);
      uvs.push(lonIndex / segments, latIndex / rings);
    }
  }
  const stride = segments + 1;
  for (let latIndex = 0; latIndex < rings; latIndex += 1) {
    for (let lonIndex = 0; lonIndex < segments; lonIndex += 1) {
      const a = latIndex * stride + lonIndex;
      const b = a + stride;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  return {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    uvs: new Float32Array(uvs),
    indices: new Uint16Array(indices)
  };
}

export class GlobeRenderer {
  constructor(canvas, labelCanvas) {
    this.canvas = canvas;
    this.labelCanvas = labelCanvas;
    this.yaw = 12;
    this.pitch = 18;
    this.distance = 3.15;
    this.lastFrame = null;
    this.textureReady = false;
    this.ready = false;

    const gl = canvas.getContext('webgl', { antialias: true, alpha: false, preserveDrawingBuffer: false });
    if (!gl) {
      this.gl = null;
      this.drawFallback();
      return;
    }
    this.gl = gl;

    this.sphereProgram = makeProgram(gl, SPHERE_VS, SPHERE_FS);
    this.pointProgram = makeProgram(gl, POINT_VS, POINT_FS);
    this.lineProgram = makeProgram(gl, LINE_VS, LINE_FS);

    this.sphere = buildSphere();
    this.sphereVbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereVbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.sphere.positions, gl.STATIC_DRAW);
    this.sphereNbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereNbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.sphere.normals, gl.STATIC_DRAW);
    this.sphereUbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.sphereUbo);
    gl.bufferData(gl.ARRAY_BUFFER, this.sphere.uvs, gl.STATIC_DRAW);
    this.sphereIbo = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sphereIbo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.sphere.indices, gl.STATIC_DRAW);

    this.pointBuffer = gl.createBuffer();
    this.lineBuffer = gl.createBuffer();

    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([12, 22, 40, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    const image = new Image();
    image.onload = () => {
      gl.bindTexture(gl.TEXTURE_2D, this.texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
      this.textureReady = true;
      this.draw();
    };
    image.src = 'assets/earth.jpg';

    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0.02, 0.027, 0.048, 1);

    this.ready = true;
    this.resize();
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
      this.labelCanvas.width = width;
      this.labelCanvas.height = height;
    }
  }

  orbit(deltaX, deltaY) {
    this.yaw -= deltaX * 0.32;
    this.pitch = Math.max(-85, Math.min(85, this.pitch + deltaY * 0.28));
    this.draw();
  }

  zoom(scaleFactor) {
    this.distance = Math.max(1.6, Math.min(7, this.distance / scaleFactor));
    this.draw();
  }

  reset() {
    this.yaw = 12;
    this.pitch = 18;
    this.distance = 3.15;
    this.draw();
  }

  setFrame(frame) {
    this.lastFrame = frame;
    this.draw();
  }

  cameraEye() {
    const yaw = this.yaw * Math.PI / 180;
    const pitch = this.pitch * Math.PI / 180;
    return [
      this.distance * Math.cos(pitch) * Math.sin(yaw),
      this.distance * Math.sin(pitch),
      this.distance * Math.cos(pitch) * Math.cos(yaw)
    ];
  }

  viewProjection() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
    const height = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
    const aspect = width / height;
    const projection = M4.perspective(38 * Math.PI / 180, aspect, 0.05, 100);
    const view = M4.lookAt(this.cameraEye(), [0, 0, 0], [0, 1, 0]);
    return M4.multiply(projection, view);
  }

  draw() {
    if (!this.gl) { this.drawFallback(); return; }
    const gl = this.gl;
    this.resize();
    const width = gl.drawingBufferWidth;
    const height = gl.drawingBufferHeight;
    const mvp = this.viewProjection();
    const frame = this.lastFrame;

    gl.viewport(0, 0, width, height);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Earth
    gl.useProgram(this.sphereProgram);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.sphereProgram, 'uMVP'), false, mvp);
    const sun = frame ? frame.sun : [1, 0, 0];
    gl.uniform3f(gl.getUniformLocation(this.sphereProgram, 'uSun'), sun[0], sun[1], sun[2]);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    gl.uniform1i(gl.getUniformLocation(this.sphereProgram, 'uTex'), 0);

    const bindAttrib = (buffer, location, size) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, 0, 0);
    };
    bindAttrib(this.sphereVbo, gl.getAttribLocation(this.sphereProgram, 'aPos'), 3);
    bindAttrib(this.sphereNbo, gl.getAttribLocation(this.sphereProgram, 'aNormal'), 3);
    bindAttrib(this.sphereUbo, gl.getAttribLocation(this.sphereProgram, 'aUV'), 2);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.sphereIbo);
    gl.drawElements(gl.TRIANGLES, this.sphere.indices.length, gl.UNSIGNED_SHORT, 0);
    gl.disableVertexAttribArray(gl.getAttribLocation(this.sphereProgram, 'aPos'));
    gl.disableVertexAttribArray(gl.getAttribLocation(this.sphereProgram, 'aNormal'));
    gl.disableVertexAttribArray(gl.getAttribLocation(this.sphereProgram, 'aUV'));

    if (!frame) { this.drawLabels(mvp, width, height, null); return; }

    // Star and planet shell
    this.drawPoints(mvp, width, height, frame.celestialPoints, false);

    // Satellite cloud
    this.drawPoints(mvp, width, height, frame.satellitePoints, false);

    // Orbit path and station markers
    if (frame.orbit && frame.orbit.length > 1) {
      this.drawLine(mvp, frame.orbit, [0.42, 0.87, 0.79, 0.9], gl.LINE_STRIP);
    }
    if (frame.markers) {
      this.drawPoints(mvp, width, height, frame.markers, false);
    }

    this.drawLabels(mvp, width, height, frame);
  }

  drawPoints(mvp, width, height, data, overlay) {
    if (!data || data.count === 0) return;
    const gl = this.gl;
    gl.useProgram(this.pointProgram);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.pointProgram, 'uMVP'), false, mvp);
    gl.uniform1f(gl.getUniformLocation(this.pointProgram, 'uScale'), Math.min(window.devicePixelRatio || 1, 2));
    gl.bindBuffer(gl.ARRAY_BUFFER, this.pointBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, data.buffer, gl.DYNAMIC_DRAW);
    const stride = 8 * 4;
    const posLoc = gl.getAttribLocation(this.pointProgram, 'aPos');
    const colorLoc = gl.getAttribLocation(this.pointProgram, 'aColor');
    const sizeLoc = gl.getAttribLocation(this.pointProgram, 'aSize');
    gl.enableVertexAttribArray(posLoc);
    gl.vertexAttribPointer(posLoc, 3, gl.FLOAT, false, stride, 0);
    gl.enableVertexAttribArray(colorLoc);
    gl.vertexAttribPointer(colorLoc, 4, gl.FLOAT, false, stride, 3 * 4);
    gl.enableVertexAttribArray(sizeLoc);
    gl.vertexAttribPointer(sizeLoc, 1, gl.FLOAT, false, stride, 7 * 4);
    gl.drawArrays(gl.POINTS, 0, data.count);
    gl.disableVertexAttribArray(posLoc);
    gl.disableVertexAttribArray(colorLoc);
    gl.disableVertexAttribArray(sizeLoc);
  }

  drawLine(mvp, points, color, mode) {
    const gl = this.gl;
    const flat = new Float32Array(points.length * 3);
    for (let i = 0; i < points.length; i += 1) {
      flat[i * 3] = points[i][0];
      flat[i * 3 + 1] = points[i][1];
      flat[i * 3 + 2] = points[i][2];
    }
    gl.useProgram(this.lineProgram);
    gl.uniformMatrix4fv(gl.getUniformLocation(this.lineProgram, 'uMVP'), false, mvp);
    gl.uniform4f(gl.getUniformLocation(this.lineProgram, 'uColor'), color[0], color[1], color[2], color[3]);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.lineBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, flat, gl.DYNAMIC_DRAW);
    const location = gl.getAttribLocation(this.lineProgram, 'aPos');
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 0, 0);
    gl.drawArrays(mode, 0, points.length);
    gl.disableVertexAttribArray(location);
  }

  drawLabels(mvp, width, height, frame) {
    const ctx = this.labelCanvas.getContext('2d');
    ctx.clearRect(0, 0, width, height);
    if (!frame) return;
    const dpr = width / Math.max(1, this.canvas.clientWidth);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'bottom';
    ctx.font = `${11 * dpr}px -apple-system, system-ui, sans-serif`;

    for (const label of frame.labels || []) {
      const projected = M4.project(mvp, label.position);
      if (!projected) continue;
      if (projected.z > 1) continue;
      const x = (projected.x * 0.5 + 0.5) * width;
      const y = (1 - (projected.y * 0.5 + 0.5)) * height;
      ctx.fillStyle = 'rgba(232, 236, 245, 0.85)';
      ctx.fillText(label.name, x, y - 8 * dpr);
    }
    for (const marker of frame.markerLabels || []) {
      const projected = M4.project(mvp, marker.position);
      if (!projected || projected.z > 1) continue;
      const x = (projected.x * 0.5 + 0.5) * width;
      const y = (1 - (projected.y * 0.5 + 0.5)) * height;
      ctx.fillStyle = 'rgba(250, 191, 107, 0.95)';
      ctx.fillText(marker.title, x, y - 8 * dpr);
    }
  }

  drawFallback() {
    const ctx = this.labelCanvas.getContext('2d');
    const canvas = this.labelCanvas;
    const width = canvas.width || canvas.clientWidth;
    const height = canvas.height || canvas.clientHeight;
    ctx.fillStyle = '#05070c';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = 'rgba(232,236,245,0.6)';
    ctx.font = '13px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText('WebGL is unavailable on this device.', width / 2, height / 2);
  }
}

// Builds the per-frame point buffers the renderer draws.
export class PointBatch {
  constructor() {
    this.data = new Float32Array(0);
    this.count = 0;
    this.capacity = 0;
  }

  reset() {
    this.count = 0;
  }

  push(position, color, size) {
    const needed = (this.count + 1) * 8;
    if (needed > this.capacity) {
      const next = new Float32Array(Math.max(needed, this.capacity * 2, 64));
      next.set(this.data);
      this.data = next;
      this.capacity = next.length;
    }
    const base = this.count * 8;
    this.data[base] = position[0];
    this.data[base + 1] = position[1];
    this.data[base + 2] = position[2];
    this.data[base + 3] = color[0];
    this.data[base + 4] = color[1];
    this.data[base + 5] = color[2];
    this.data[base + 6] = color[3];
    this.data[base + 7] = size;
    this.count += 1;
  }

  get buffer() {
    return this.data.buffer.slice(0, this.count * 8 * 4);
  }
}

export { M4 };
