// Live undistortion on the GPU: each frame is resampled through a precomputed
// map (output pixel -> source pixel, from buildUndistortMap), so any lens model
// that the CPU path supports works here unchanged.
import type { UndistortMap } from "./undistort";

const VS = `#version 300 es
in vec2 pos;
void main() { gl_Position = vec4(pos, 0.0, 1.0); }`;

// Output pixel p (top-left origin). Left of `split` (in output pixels) shows the
// raw frame scaled to the output size; right of it, the undistorted frame.
const FS = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform highp sampler2D map;
uniform vec2 srcSize;
uniform vec2 outSize;
uniform float split;
out vec4 color;
void main() {
  ivec2 p = ivec2(int(gl_FragCoord.x), int(outSize.y) - 1 - int(gl_FragCoord.y));
  vec2 s = float(p.x) < split
    ? (vec2(p) + 0.5) * srcSize / outSize - 0.5
    : texelFetch(map, p, 0).xy;
  if (!(s.x >= -0.5 && s.y >= -0.5 && s.x <= srcSize.x - 0.5 && s.y <= srcSize.y - 0.5)) {
    color = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  color = vec4(texture(src, (s + 0.5) / srcSize).rgb, 1.0);
}`;

export class GlUndistorter {
  readonly gl: WebGL2RenderingContext;
  private prog: WebGLProgram;
  private srcTex: WebGLTexture;
  private mapTex: WebGLTexture;
  private u: Record<"src" | "map" | "srcSize" | "outSize" | "split", WebGLUniformLocation | null>;
  private mapSize: [number, number] = [0, 0];

  constructor(readonly canvas: HTMLCanvasElement | OffscreenCanvas) {
    const gl = canvas.getContext("webgl2", { preserveDrawingBuffer: true, antialias: false }) as WebGL2RenderingContext | null;
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? "shader error");
      return sh;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link error");
    this.prog = prog;
    gl.useProgram(prog);
    // One triangle covering the viewport.
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    this.u = {
      src: gl.getUniformLocation(prog, "src"),
      map: gl.getUniformLocation(prog, "map"),
      srcSize: gl.getUniformLocation(prog, "srcSize"),
      outSize: gl.getUniformLocation(prog, "outSize"),
      split: gl.getUniformLocation(prog, "split"),
    };
    const tex = (unit: number, filter: number) => {
      const t = gl.createTexture()!;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, t);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return t;
    };
    this.srcTex = tex(0, gl.LINEAR);
    this.mapTex = tex(1, gl.NEAREST);
    gl.uniform1i(this.u.src, 0);
    gl.uniform1i(this.u.map, 1);
  }

  /** Set the map; the output (canvas) takes its size. */
  setMap(m: UndistortMap): void {
    const { gl } = this;
    const data = new Float32Array(m.map.length);
    for (let i = 0; i < data.length; i++) data[i] = Number.isFinite(m.map[i]) ? m.map[i] : -1e6;
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.mapTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG32F, m.width, m.height, 0, gl.RG, gl.FLOAT, data);
    this.mapSize = [m.width, m.height];
    this.canvas.width = m.width;
    this.canvas.height = m.height;
    gl.viewport(0, 0, m.width, m.height);
  }

  /**
   * Draw one frame. `splitFraction`: 0 = all undistorted, 1 = all raw.
   * The source's size must be the size the map was built for (in source pixels).
   */
  draw(source: TexImageSource, srcWidth: number, srcHeight: number, splitFraction = 0): void {
    const { gl } = this;
    if (!this.mapSize[0]) return;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    gl.useProgram(this.prog);
    gl.uniform2f(this.u.srcSize, srcWidth, srcHeight);
    gl.uniform2f(this.u.outSize, this.mapSize[0], this.mapSize[1]);
    gl.uniform1f(this.u.split, splitFraction * this.mapSize[0]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  dispose(): void {
    const { gl } = this;
    gl.deleteTexture(this.srcTex);
    gl.deleteTexture(this.mapTex);
    gl.deleteProgram(this.prog);
  }
}
