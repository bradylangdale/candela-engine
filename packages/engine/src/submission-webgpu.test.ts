import { describe, expect, it } from "vitest";
import { OCTA_BINS, OCTA_FLOATS_PER_BIN } from "./octa";
import { dispatchOctahedralCompute } from "./submission-webgpu";

function fakeDevice() {
  const calls: any = { buffers: [], writes: [], passes: [] };
  const device: any = {
    queue: {
      writeBuffer: (buf: any, offset: number, data: any) =>
        calls.writes.push({ buf, offset, data }),
    },
    createBuffer: (desc: any) => {
      const buf = { desc, size: desc.size, id: calls.buffers.length };
      calls.buffers.push(buf);
      return buf;
    },
    createShaderModule: (desc: any) => ({ code: desc.code }),
    createBindGroupLayout: (desc: any) => ({ desc }),
    createPipelineLayout: (desc: any) => ({ desc }),
    createComputePipeline: (desc: any) => ({
      desc,
      entryPoint: desc.compute.entryPoint,
    }),
    createBindGroup: (desc: any) => ({ desc }),
  };
  const encoder: any = {
    beginComputePass: () => {
      const pass: any = {
        setPipeline: (p: any) => (pass.pipeline = p),
        setBindGroup: (i: number, g: any) => (pass.bindGroup = g),
        dispatchWorkgroups: (x: number, y: number, z: number) =>
          calls.passes.push({ x, y, z }),
        end: () => {},
      };
      return pass;
    },
  };
  return { device, encoder, calls };
}

describe("#416 octa compute dispatch in submission", () => {
  it("dispatches one workgroup for a <=64-probe batch and uploads all four buffers", () => {
    const { device, encoder, calls } = fakeDevice();
    const batch = [0, 1, 2];
    const raysPerProbe = 2;
    const octa = {
      batch,
      rays: new Float32Array(batch.length * raysPerProbe * 8),
      cache: new Float32Array(8 * OCTA_BINS * OCTA_FLOATS_PER_BIN),
      probeCount: 8,
      raysPerProbe,
      maxDist: 32,
    };
    const { workgroupCount, cacheBuffer } = dispatchOctahedralCompute(
      device,
      encoder,
      octa,
    );
    expect(workgroupCount).toBe(1);
    expect(calls.passes).toEqual([{ x: 1, y: 1, z: 1 }]);
    expect(calls.buffers).toHaveLength(4);
    expect(calls.writes).toHaveLength(4);
    // params buffer: u32 raysPerProbe, f32 maxDist
    const params = new DataView(
      calls.writes[0].data.buffer,
      calls.writes[0].data.byteOffset,
    );
    expect(params.getUint32(0, true)).toBe(2);
    expect(params.getFloat32(4, true)).toBe(32);
    expect(cacheBuffer.size).toBe(octa.cache.byteLength);
  });

  it("scales workgroups at 64 probes/workgroup", () => {
    const { device, encoder, calls } = fakeDevice();
    const batch = Array.from({ length: 65 }, (_, i) => i);
    const octa = {
      batch,
      rays: new Float32Array(batch.length * 2 * 8),
      cache: new Float32Array(128 * OCTA_BINS * OCTA_FLOATS_PER_BIN),
      probeCount: 128,
      raysPerProbe: 2,
    };
    expect(
      dispatchOctahedralCompute(device, encoder, octa).workgroupCount,
    ).toBe(2);
    expect(calls.passes[0].x).toBe(2);
  });

  it("rejects wrong-shaped cache/rays instead of dispatching silently", () => {
    const { device, encoder } = fakeDevice();
    const base = {
      batch: [0],
      rays: new Float32Array(2 * 8),
      cache: new Float32Array(1 * OCTA_BINS * OCTA_FLOATS_PER_BIN),
      probeCount: 1,
      raysPerProbe: 2,
    };
    expect(() =>
      dispatchOctahedralCompute(device, encoder, {
        ...base,
        cache: new Float32Array(4),
      }),
    ).toThrow(/cache length/);
    expect(() =>
      dispatchOctahedralCompute(device, encoder, {
        ...base,
        rays: new Float32Array(3),
      }),
    ).toThrow(/rays length/);
    expect(() =>
      dispatchOctahedralCompute(device, encoder, { ...base, raysPerProbe: 1 }),
    ).toThrow(/raysPerProbe/);
    expect(() =>
      dispatchOctahedralCompute(device, encoder, { ...base, maxDist: 0 }),
    ).toThrow(/maxDist/);
  });
});
