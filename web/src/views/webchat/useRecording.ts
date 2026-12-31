import * as React from 'react';
import { api, errorCopy } from '../../lib/utils';
import type { WebChatViewProps } from '../WebChatView';

const WEBCHAT = 'ext-webchat';
const MAX_TRANSCRIBE_BYTES = 5 * 1024 * 1024;

export function useRecording(
  activeId: string,
  activeIdRef: React.RefObject<string>,
  textareaRef: React.RefObject<HTMLTextAreaElement | null>,
  setDraft: React.Dispatch<React.SetStateAction<string>>,
  showToast: WebChatViewProps['showToast'],
  authDisabled: boolean,
  sending: boolean,
) {
  const [recording, setRecording] = React.useState(false);
  const [transcribing, setTranscribing] = React.useState(false);
  const mediaRecorderRef = React.useRef<MediaRecorder | null>(null);
  const recordingStreamRef = React.useRef<MediaStream | null>(null);
  const recordingChunksRef = React.useRef<Blob[]>([]);
  const recordingCancelledRef = React.useRef(false);
  const recordingStartRef = React.useRef(false);
  const mountedRef = React.useRef(true);

  const releaseRecordingStream = () => {
    const stream = recordingStreamRef.current;
    recordingStreamRef.current = null;
    stream?.getTracks().forEach((track) => track.stop());
  };

  const transcribeRecording = async (blob: Blob): Promise<void> => {
    if (!blob.size) {
      showToast('没有录到声音，请靠近麦克风重试或直接输入文字', 'error');
      return;
    }
    if (blob.size > MAX_TRANSCRIBE_BYTES) {
      showToast('录音不能超过 5MB，请缩短录音后重试', 'error');
      return;
    }
    setTranscribing(true);
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ''));
        reader.onerror = () => reject(new Error('读取录音失败'));
        reader.readAsDataURL(blob);
      });
      const mime = blob.type.split(';', 1)[0]?.toLowerCase() ?? '';
      const extension = mime === 'audio/mp4' || mime === 'audio/x-m4a' || mime === 'audio/m4a'
        ? 'm4a'
        : mime === 'audio/ogg'
          ? 'ogg'
          : mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave'
            ? 'wav'
            : mime === 'audio/mpeg' || mime === 'audio/mp3'
              ? 'mp3'
              : 'webm';
      const result = await api<{ ok?: boolean; text?: string; error?: string }>(
        'POST',
        `/api/ext/${WEBCHAT}/transcribe`,
        { audio: dataUrl, filename: `recording.${extension}` },
      );
      if (activeId !== activeIdRef.current || !mountedRef.current) return;
      if (result.ok === false) {
        showToast(String(result.error || '语音转写失败，请检查语音模型配置后重试'), 'error');
        return;
      }
      const text = String(result.text ?? '').trim();
      if (!text) {
        showToast('没有识别到语音内容，请靠近麦克风重试或直接输入文字', 'error');
        return;
      }
      setDraft((current) => (current.trim() ? `${current.trimEnd()}\n${text}` : text));
      textareaRef.current?.focus();
      showToast('语音已转写，请确认后发送', 'success');
    } catch (err) {
      showToast(errorCopy('语音转写失败', '请检查语音模型配置后重试', err), 'error');
    } finally {
      setTranscribing(false);
    }
  };

  const beginRecording = async (): Promise<void> => {
    if (recording || transcribing || sending) return;
    if (authDisabled) {
      showToast('无鉴权模式已禁止录音，请登录后再试', 'error');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      showToast('当前浏览器不支持录音，请切换到最新版 Chrome 或 Edge，或直接输入文字', 'error');
      return;
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error
        ? String((error as { name?: unknown }).name ?? '')
        : '';
      showToast(
        name === 'NotAllowedError' || name === 'SecurityError'
          ? '麦克风权限被拒绝，请在浏览器地址栏允许麦克风后重试'
          : '无法启动麦克风，请检查系统录音权限后重试',
        'error',
      );
      return;
    }
    if (!mountedRef.current || activeId !== activeIdRef.current) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    const preferredMime = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ].find((mime) => MediaRecorder.isTypeSupported(mime));
    let recorder: MediaRecorder;
    try {
      recorder = preferredMime
        ? new MediaRecorder(stream, { mimeType: preferredMime })
        : new MediaRecorder(stream);
    } catch {
      stream.getTracks().forEach((track) => track.stop());
      showToast('无法启动录音，请检查麦克风设备后重试', 'error');
      return;
    }

    recordingStreamRef.current = stream;
    recordingChunksRef.current = [];
    recordingCancelledRef.current = false;
    mediaRecorderRef.current = recorder;
    setRecording(true);

    recorder.addEventListener('dataavailable', (event) => {
      if (event.data.size > 0) recordingChunksRef.current.push(event.data);
    });
    recorder.addEventListener('error', () => {
      recordingCancelledRef.current = true;
      setRecording(false);
      releaseRecordingStream();
      showToast('录音过程中出现问题，请检查麦克风权限后重试', 'error');
    });
    recorder.addEventListener('stop', () => {
      setRecording(false);
      releaseRecordingStream();
      const chunks = recordingChunksRef.current;
      recordingChunksRef.current = [];
      mediaRecorderRef.current = null;
      if (recordingCancelledRef.current || activeId !== activeIdRef.current) {
        recordingCancelledRef.current = false;
        return;
      }
      if (!chunks.length) {
        showToast('没有录到声音，请靠近麦克风重试或直接输入文字', 'error');
        return;
      }
      const type = recorder.mimeType || preferredMime || 'audio/webm';
      void transcribeRecording(new Blob(chunks, { type }));
    });
    try {
      recorder.start(250);
    } catch {
      mediaRecorderRef.current = null;
      recordingChunksRef.current = [];
      setRecording(false);
      releaseRecordingStream();
      showToast('无法启动录音，请检查麦克风设备后重试', 'error');
    }
  };

  const startRecording = async (): Promise<void> => {
    if (recordingStartRef.current) return;
    recordingStartRef.current = true;
    try {
      await beginRecording();
    } finally {
      recordingStartRef.current = false;
    }
  };

  const stopRecording = (): void => {
    const recorder = mediaRecorderRef.current;
    if (!recorder || recorder.state === 'inactive') return;
    recorder.stop();
  };

  const cancelRecording = (): void => {
    const recorder = mediaRecorderRef.current;
    recordingCancelledRef.current = true;
    if (recorder && recorder.state !== 'inactive') {
      recorder.stop();
    } else {
      releaseRecordingStream();
      setRecording(false);
      recordingChunksRef.current = [];
    }
    showToast('已取消本次录音', 'info');
  };

  React.useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      recordingCancelledRef.current = true;
      const recorder = mediaRecorderRef.current;
      if (recorder && recorder.state !== 'inactive') {
        try {
          recorder.stop();
        } catch {
          // Recorder may already be shutting down.
        }
      }
      const stream = recordingStreamRef.current;
      recordingStreamRef.current = null;
      stream?.getTracks().forEach((track) => track.stop());
      recordingChunksRef.current = [];
    };
  }, []);

  return { recording, transcribing, startRecording, stopRecording, cancelRecording };
}
