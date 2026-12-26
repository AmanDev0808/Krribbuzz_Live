import { loginUser, signupUser } from '../services/authService.js';
import { issueWebSocketTicket } from '../services/wsTicketService.js';

export async function signup(req, res, next) {
  try {
    const result = await signupUser(req.validated.body);
    return res.status(201).json(result);
  } catch (err) {
    return next(err);
  }
}

export async function login(req, res, next) {
  try {
    const result = await loginUser(req.validated.body);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}

export async function createWsTicket(req, res, next) {
  try {
    const result = issueWebSocketTicket(req.user);
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
}
