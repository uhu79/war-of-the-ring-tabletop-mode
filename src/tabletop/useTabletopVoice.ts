import { useEffect, useRef, useState } from 'react';

interface SpeechRecognitionResultLike {
  readonly isFinal: boolean;
  readonly 0: { readonly transcript: string };
}

interface SpeechRecognitionEventLike {
  readonly resultIndex: number;
  readonly results: {
    readonly length: number;
    readonly [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

export interface TabletopVoiceState {
  supported: boolean;
  listening: boolean;
  lastTranscript: string;
  error: string | null;
}

export function useTabletopVoice(
  active: boolean,
  onTranscript: (text: string) => void,
  lang = 'en-US',
): TabletopVoiceState {
  const [listening, setListening] = useState(false);
  const [lastTranscript, setLastTranscript] = useState('');
  const [error, setError] = useState<string | null>(null);
  const callbackRef = useRef(onTranscript);
  callbackRef.current = onTranscript;

  const supported = typeof window !== 'undefined' && getSpeechRecognitionCtor() !== null;

  useEffect(() => {
    if (!active || !supported) {
      setListening(false);
      return;
    }

    const Ctor = getSpeechRecognitionCtor();
    if (!Ctor) return;

    let stopped = false;
    const recognition = new Ctor();
    recognition.lang = lang;
    recognition.continuous = true;
    recognition.interimResults = false;

    recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        if (!result || !result.isFinal) continue;
        const text = result[0].transcript.trim();
        if (!text) continue;
        setLastTranscript(text);
        callbackRef.current(text);
      }
    };

    recognition.onerror = (event) => {
      if (event.error === 'no-speech' || event.error === 'aborted') return;
      setError(event.error);
    };

    recognition.onend = () => {
      if (!stopped) {
        try {
          recognition.start();
        } catch {
          setListening(false);
        }
      } else {
        setListening(false);
      }
    };

    try {
      setError(null);
      recognition.start();
      setListening(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'mic_start_failed');
      setListening(false);
    }

    return () => {
      stopped = true;
      try {
        recognition.stop();
      } catch {
        // Already stopped.
      }
      setListening(false);
    };
  }, [active, supported, lang]);

  return { supported, listening, lastTranscript, error };
}