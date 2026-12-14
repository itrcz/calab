import type { ruThreads } from '../ru/threads';
import type { DictShape } from '../types';

/** Spanish UI strings — message threads (ADR-0192). */
export const esThreads: DictShape<typeof ruThreads> = {
  'thread.title': 'Hilo',
  'thread.replies': { one: '{n} respuesta', many: '{n} respuestas', other: '{n} respuestas' },
  'thread.open': 'Abrir hilo',
  'thread.reply': 'Responder en el hilo',
  'thread.close': 'Cerrar hilo',
  'thread.alsoRoom': 'Enviar también a #{room}',
  'thread.alsoDm': 'Enviar también al chat',
  'thread.alsoQuoteBlocked': 'Una cita del hilo no puede ir a la sala',
  'thread.empty': 'Aún no hay respuestas',
  'thread.emptyHint': 'Todos los que abran el hilo verán tu respuesta',
  'thread.deleted': 'Mensaje eliminado',
  'thread.loadFailed': 'No se pudo cargar el hilo',
  'thread.placeholder': 'Responder en el hilo…',
  'thread.inThread': 'Respuesta en el hilo',
  'thread.lastReply': 'Última respuesta {time}',
};
