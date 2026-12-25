// 麦克风采集：优先用 AudioWorklet，没有就退回 ScriptProcessor，重采样成 16 kHz PCM16 交出去。
import { makeVoiceResampler, VOICE_UP_CHUNK, VOICE_UP_RATE } from './voice-model.js'

const PROCESSOR = 'mesh-voice-capture'
const WORKLET_SOURCE = `
const makeVoiceResampler = ${makeVoiceResampler.toString()};
class MeshVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.push = makeVoiceResampler(sampleRate, ${VOICE_UP_RATE}, ${VOICE_UP_CHUNK}, (buf) => {
      this.port.postMessage(buf.buffer, [buf.buffer]);
    });
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) this.push(ch);
    return true;
  }
}
registerProcessor('${PROCESSOR}', MeshVoiceCapture);
`

/** 开始采集，返回停止函数。AudioWorkletNode、URL、Blob 由调用方给出，没有就走回退。 */
export async function captureVoice({ ctx, stream, onChunk, AudioWorkletNode, URL, Blob }) {
  const useWorklet = Boolean(ctx.audioWorklet && AudioWorkletNode && URL?.createObjectURL && Blob)
  if (useWorklet && !ctx.__meshVoiceWorklet) {
    const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }))
    try {
      await ctx.audioWorklet.addModule(url)
    } finally {
      URL.revokeObjectURL?.(url)
    }
    ctx.__meshVoiceWorklet = true
  }

  const source = ctx.createMediaStreamSource(stream)
  // 接一个静音的出口，节点才会一直运行
  const sink = ctx.createGain()
  sink.gain.value = 0
  sink.connect(ctx.destination)
  let node
  if (useWorklet) {
    node = new AudioWorkletNode(ctx, PROCESSOR)
    node.port.onmessage = (e) => onChunk(new Int16Array(e.data))
  } else {
    node = ctx.createScriptProcessor(4096, 1, 1)
    const push = makeVoiceResampler(ctx.sampleRate, VOICE_UP_RATE, VOICE_UP_CHUNK, onChunk)
    node.onaudioprocess = (e) => push(e.inputBuffer.getChannelData(0))
  }
  source.connect(node)
  node.connect(sink)

  return () => {
    try {
      if (node.port) node.port.onmessage = null
      node.onaudioprocess = null
      for (const each of [node, source, sink]) each.disconnect?.()
    } catch {
      // 声音通道已经关了
    }
  }
}
