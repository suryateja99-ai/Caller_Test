import { Modality, type GoogleGenAI, type LiveServerMessage } from '@google/genai';
import type { VoiceOptionId } from '../types.ts';

/**
 * Gemini Live connection settings, matched to the original AI Caller (ACaller) whose voice sounds
 * natural: native-audio Live model, prebuilt voice (default "Leda"), model fallbacks, and the
 * server's default voice-activity detection. Everything is overridable through env vars.
 */
export const DEFAULT_LIVE_MODEL = 'gemini-3.8-live';
export const DEFAULT_LIVE_FALLBACKS = ['gemini-3.1-flash-live-preview', 'gemini-2.5-flash-native-audio-latest'];
export const DEFAULT_LIVE_VOICE: VoiceOptionId = 'Leda';

export function getLiveModels(): string[] {
  const primary = process.env.GEMINI_LIVE_MODEL?.trim() || DEFAULT_LIVE_MODEL;
  const rawFallbacks = process.env.GEMINI_LIVE_FALLBACKS;
  const fallbacks =
    rawFallbacks != null
      ? rawFallbacks
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
      : DEFAULT_LIVE_FALLBACKS;
  return [...new Set([primary, ...fallbacks])];
}

export function getDefaultLiveVoice(allowed: readonly VoiceOptionId[]): VoiceOptionId {
  const fromEnv = process.env.GEMINI_LIVE_VOICE?.trim() as VoiceOptionId | undefined;
  return fromEnv && allowed.includes(fromEnv) ? fromEnv : DEFAULT_LIVE_VOICE;
}

export interface LiveCallbacks {
  onmessage: (message: LiveServerMessage) => void;
  onerror: (err: unknown) => void;
  onclose: () => void;
}

export type LiveSession = Awaited<ReturnType<GoogleGenAI['live']['connect']>>;

/**
 * Connects to Gemini Live, trying each configured model in order until one sends `setupComplete`.
 * NOTE: deliberately no `languageCode`, `temperature` or custom VAD overrides: forcing those on a
 * native-audio model degraded prosody and made the voice sound flat/robotic and clipped.
 */
export async function connectGeminiLive(
  ai: GoogleGenAI,
  params: { voiceName: VoiceOptionId; systemInstruction: string; callbacks: LiveCallbacks }
): Promise<{ session: LiveSession; model: string }> {
  const models = getLiveModels();
  const setupTimeoutMs = Number(process.env.GEMINI_LIVE_SETUP_TIMEOUT_MS) || 8000;
  const failures: string[] = [];

  for (const model of models) {
    let ready = false;
    let settle: (r: { ok: boolean; why?: string }) => void = () => {};
    const setup = new Promise<{ ok: boolean; why?: string }>((resolve) => {
      settle = resolve;
    });
    const timer = setTimeout(() => settle({ ok: false, why: `no setupComplete in ${setupTimeoutMs}ms` }), setupTimeoutMs);

    try {
      const connecting = ai.live.connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: params.voiceName } } },
          systemInstruction: params.systemInstruction,
          // Both directions must be transcribed, otherwise only one side is captured.
          inputAudioTranscription: {},
          outputAudioTranscription: {},
        },
        callbacks: {
          onmessage: (message: LiveServerMessage) => {
            if (!ready) {
              if (message.setupComplete) {
                ready = true;
                settle({ ok: true });
              }
              return;
            }
            params.callbacks.onmessage(message);
          },
          onerror: (err: unknown) => {
            if (!ready) {
              settle({ ok: false, why: err instanceof Error ? err.message : 'error' });
              return;
            }
            params.callbacks.onerror(err);
          },
          onclose: () => {
            if (!ready) {
              settle({ ok: false, why: 'closed before setup' });
              return;
            }
            params.callbacks.onclose();
          },
        },
      });
      // connect() can reject or hang if the socket closes early, so race it with the setup outcome.
      connecting.catch((e: unknown) => settle({ ok: false, why: `connect: ${e instanceof Error ? e.message : String(e)}` }));

      const result = await setup;
      clearTimeout(timer);
      if (!result.ok) {
        failures.push(`${model}: ${result.why}`);
        console.error(`[gemini-live] model ${model} failed: ${result.why}`);
        connecting.then((s) => s.close()).catch(() => {});
        continue;
      }
      const session = await connecting;
      if (model !== models[0]) console.warn(`[gemini-live] using fallback model ${model}`);
      return { session, model };
    } catch (err) {
      clearTimeout(timer);
      failures.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
      console.error(`[gemini-live] connect ${model} failed`, err instanceof Error ? err.message : err);
    }
  }

  throw new Error(`All Gemini Live models failed (${failures.join('; ')})`);
}
