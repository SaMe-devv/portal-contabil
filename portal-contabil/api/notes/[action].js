// /api/notes/chave | ciencia — autoatendimento do cliente
import { handleApi } from '../../lib/routes.js';

export default function handler(req, res) {
  return handleApi(req, res, new URL(`/api/notes/${req.query.action}`, 'http://localhost'));
}
