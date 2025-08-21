// src/services/audioService.ts
import AudioRecord from 'react-native-audio-record';
import { NativeModules, Platform } from 'react-native';
import OpusScript from 'opusscript';
import { sendBase64, setOnReceive } from './bluetoothService';

(global as any).Buffer = require('buffer').Buffer;

const SAMPLE_RATE = 48000; // Opus prefers 48k
const CHANNELS = 1;
const BITS = 16;
const FRAME_MS = 20;
const FRAME_SAMPLES = (SAMPLE_RATE * FRAME_MS) / 1000; // 960
const FRAME_BYTES = FRAME_SAMPLES * (BITS / 8); // 1920
const AUDIO_BUFFER_MS = 40;

const AudioTrackModule = NativeModules.AudioTrackModule || null; // optional native module

let encoder: any = null;
let decoder: any = null;
let pcmAccumulator = Buffer.alloc(0);
let recording = false;
let muted = false;

/**
 * Initialize Opus encoder/decoder (lazy)
 */
function ensureOpus() {
  if (!encoder) {
    try {
      const app = (OpusScript as any).Application && (OpusScript as any).Application.VOIP
        ? (OpusScript as any).Application.VOIP
        : (OpusScript as any).Application.AUDIO;
      encoder = new (OpusScript as any)(SAMPLE_RATE, CHANNELS, app);
    } catch (e) {
      encoder = new (OpusScript as any)(SAMPLE_RATE, CHANNELS, (OpusScript as any).Application.AUDIO);
    }
  }
  if (!decoder) {
    try {
      decoder = new (OpusScript as any)(SAMPLE_RATE, CHANNELS, (OpusScript as any).Application.AUDIO);
    } catch (e) {
      decoder = new (OpusScript as any)(SAMPLE_RATE, CHANNELS, (OpusScript as any).Application.AUDIO);
    }
  }
}

/**
 * Start speaker (AudioTrack) if native module exists
 */
async function startSpeaker() {
  if (Platform.OS !== 'android' || !AudioTrackModule) return;
  try {
    await AudioTrackModule.start(SAMPLE_RATE, CHANNELS, BITS, AUDIO_BUFFER_MS);
  } catch (e) {
    console.warn('AudioTrackModule.start failed', e);
  }
}

/**
 * Stop speaker
 */
async function stopSpeaker() {
  if (Platform.OS !== 'android' || !AudioTrackModule) return;
  try { await AudioTrackModule.stop(); } catch (e) {}
}

/**
 * Play a base64-encoded PCM chunk using AudioTrackModule.
 * If AudioTrackModule not present, this is a no-op (you can implement file-based fallback).
 */
function playPcmBase64(pcmB64: string) {
  if (Platform.OS === 'android' && AudioTrackModule) {
    try {
      AudioTrackModule.writeBase64(pcmB64);
    } catch (e) {
      console.warn('AudioTrack write failed', e);
    }
  } else {
    // No native playback available — cannot play raw PCM in JS reliably.
    // If you didn't add the Java AudioTrackModule, consider adding it for correct playback.
  }
}

/**
 * Called by bluetoothService when a base64 Opus packet arrives
 */
function handleIncomingOpusBase64(b64Opus: string) {
  try {
    ensureOpus();
    const encoded = Buffer.from(b64Opus, 'base64');
    const pcmBuf: Buffer = decoder.decode(encoded); // PCM16LE buffer
    const pcmBase64 = Buffer.from(pcmBuf).toString('base64');
    playPcmBase64(pcmBase64);
  } catch (e) {
    console.warn('Opus decode/play error', e);
  }
}

/**
 * Start mic capture, encode frames to Opus and send them via bluetooth
 */
export async function startAudio() {
  if (recording) return;
  ensureOpus();

  // register receive handler
  setOnReceive(handleIncomingOpusBase64);

  await startSpeaker();

  await AudioRecord.init({
    sampleRate: SAMPLE_RATE,
    channels: CHANNELS,
    bitsPerSample: BITS,
    bufferSize: Math.round((SAMPLE_RATE * (BITS / 8) * Math.min(FRAME_MS, AUDIO_BUFFER_MS)) / 1000),
  } as any);

  pcmAccumulator = Buffer.alloc(0);
  recording = true;
  AudioRecord.start();

  AudioRecord.on('data', (base64Chunk: string) => {
    if (!recording) return;
    try {
      const chunk = Buffer.from(base64Chunk, 'base64'); // raw PCM
      pcmAccumulator = Buffer.concat([pcmAccumulator, chunk]);

      while (pcmAccumulator.length >= FRAME_BYTES) {
        const frame = pcmAccumulator.slice(0, FRAME_BYTES);
        pcmAccumulator = pcmAccumulator.slice(FRAME_BYTES);

        if (!muted) {
          try {
            const encoded = encoder.encode(frame, FRAME_SAMPLES); // returns Buffer/Uint8Array
            const b64 = Buffer.from(encoded).toString('base64');
            // send via bluetooth
            sendBase64(b64);
          } catch (e) {
            console.warn('Opus encode/send error', e);
          }
        }
      }
    } catch (e) {
      console.warn('AudioRecord.on data error', e);
    }
  });
}

/**
 * Stop audio capture and playback
 */
export async function stopAudio() {
  if (!recording) return;
  recording = false;
  try { await AudioRecord.stop(); } catch (e) {}
  try { await stopSpeaker(); } catch (e) {}
  // optionally free encoder/decoder
  try { if (encoder && encoder.free) encoder.free(); } catch (e) {}
  try { if (decoder && decoder.free) decoder.free(); } catch (e) {}
  encoder = null;
  decoder = null;
}

/**
 * Toggle mute
 */
export function toggleMute() {
  muted = !muted;
}

/**
 * Start speaker helper exported (if other parts need it)
 */
export { startSpeaker };
