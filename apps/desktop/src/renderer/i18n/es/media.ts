import type { ruMedia } from '../ru/media';
import type { DictShape } from '../types';

/** Spanish UI strings — audio / video player in the chat (docs/08). Same keys as ru/media.ts. */
export const esMedia: DictShape<typeof ruMedia> = {
  'media.audio': 'Audio «{name}»',
  'media.video': 'Vídeo «{name}»',
  'media.play': 'Reproducir',
  'media.pause': 'Pausa',
  'media.seek': 'Buscar',
  'media.position': '{pos} de {total}',
  'media.speed': 'Velocidad: {rate}',
  'media.mute': 'Silenciar',
  'media.unmute': 'Activar sonido',
  'media.volume': 'Volumen',
  'media.fullscreen': 'Pantalla completa',
  'media.pip': 'Imagen en imagen',
  'media.nowPlaying': 'Reproduciendo',
  'media.jump': 'Mostrar mensaje',
  'media.close': 'Cerrar reproductor',
  'media.error': 'No se puede reproducir',
  'media.voice': 'Mensaje de voz',
  'media.voiceDownload': 'Descargar el mensaje de voz: este navegador no reproduce Ogg/Opus',
  'media.voiceRecord': 'Mensaje de voz: mantén pulsado para grabar',
  'media.voiceHoldHint': 'Mantén pulsado el botón del micrófono para grabar un mensaje de voz',
  'media.voiceRecording': 'Grabando un mensaje de voz',
  'media.voiceSlideCancel': 'Desliza a la izquierda para cancelar',
  'media.voiceSlideCancelEsc': 'Desliza a la izquierda o Esc para cancelar',
};
