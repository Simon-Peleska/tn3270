// The open sessions, and the websockets watching them: each frame from a browser goes to its
// session, each message back is serialized and handed to the socket.
import { randomUUID } from "node:crypto";
import { Session } from "./session.js";
import { parseClientMessage, parseLogon } from "./protocol.js";
import { AppError, describeError } from "./errors.js";
import { ownerOf } from "./userdata.js";
import { logger } from "./log.js";

/**
 * A viewer's websocket.
 * @typedef {object} ViewerSocket
 * @property {(text: string) => void} send a serialized message
 * @property {(code: number, reason: string) => void} close
 */

export class SessionRegistry {
  /** @param {import('./config.js').Config} config */
  constructor(config) {
    this.config = config;
    this.log = logger("registry");
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
  }

  /**
   * @param {{ ip: string, user: string }} [client]
   * @param {{ model?: number, oversize?: string }} [size]
   * @returns {{ id: string, rows: number, cols: number }}
   */
  create(client = { ip: "", user: "" }, size = {}) {
    const open = this.sessions.size;
    if (open >= this.config.sessions.maxSessions)
      throw new AppError("E3002", `${open} sessions are already open`);
    const session = new Session(this.config, size);
    session.startedBy = client.user || client.ip || "Unknown";
    session.remoteUser = client.user;
    session.onClosed = () => {
      this.sessions.delete(session.id);
      this.log.info("session removed", {
        session: session.id,
        remaining: this.sessions.size,
      });
    };
    if (this.config.emulator.defaultHost !== null)
      session.connect(this.config.emulator.defaultHost);
    this.sessions.set(session.id, session);
    this.log.info("session created", {
      session: session.id,
      ...client,
      model: session.emulator.s.model,
      oversize: session.oversize,
      total: this.sessions.size,
    });
    return {
      id: session.id,
      rows: session.screen.rows,
      cols: session.screen.cols,
    };
  }

  /** @param {string} id @returns {Session} */
  get(id) {
    const session = this.sessions.get(id);
    if (session === undefined) throw new AppError("E3001", id);
    return session;
  }

  /** @param {string} id @param {string} pass @returns {void} */
  terminate(id, pass) {
    this.get(id).terminate(pass);
  }

  /**
   * @param {string} id
   * @param {string} pass the owner's
   * @param {string} body JSON `{ user, password }`
   * @returns {Promise<void>}
   */
  logon(id, pass, body) {
    const session = this.get(id);
    const { user, password } = parseLogon(body);
    return session.logonByHand(pass, user, password);
  }

  /** @returns {Array<{ id: string, startedAt: string, startedBy: string }>} */
  list() {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      startedAt: session.startedAt,
      startedBy: session.startedBy,
    }));
  }

  /**
   * Joins a websocket to a session as a viewer; the session decides its role.
   * @param {string} id
   * @param {{ ip: string, user: string }} client
   * @param {string | undefined} pass
   * @param {string} tab the id the browser tab sends with its saves
   * @param {ViewerSocket} socket
   * @returns {{ viewerId: string, message: (text: string) => void, detach: () => void }}
   */
  attach(id, client, pass, tab, socket) {
    const session = this.get(id);
    const viewerId = randomUUID().slice(0, 8);
    // What a viewer is sent in one turn, a paint and the status with it, goes
    // out as one frame: an array when there is more than one message.
    /** @type {import('./protocol.js').ServerMessage[] | null} */
    let outbox = null;
    let attached = true;
    /** @type {import('./session.js').Viewer} */
    const viewer = {
      id: viewerId,
      role: "observer",
      ip: client.ip,
      user: client.user,
      pass,
      tab,
      sendMessage: (msg) => {
        if (outbox === null) {
          outbox = [];
          queueMicrotask(() => {
            const batch = /** @type {any[]} */ (outbox);
            outbox = null;
            socket.send(JSON.stringify(batch.length === 1 ? batch[0] : batch));
          });
        }
        outbox.push(msg);
      },
      // Behind the messages still in the outbox, which say why.
      close: (code = 1008, reason = "refused") =>
        queueMicrotask(() => socket.close(code, reason)),
    };
    session.attach(viewer);
    return {
      viewerId,
      message: (text) => {
        if (!attached) return;
        try {
          session.handleClientMessage(viewer, parseClientMessage(text));
        } catch (err) {
          const { code, summary } = describeError(err);
          this.log.warn("bad client message", {
            session: id,
            viewer: viewerId,
            code,
            summary,
          });
          viewer.sendMessage({ type: "error", code, message: summary });
        }
      },
      detach: () => {
        if (!attached) return;
        attached = false;
        session.detach(viewer);
      },
    };
  }

  /**
   * The tab that saved already shows it; the owner's other tabs fetch it anew.
   *
   * @param {string} owner
   * @param {string} savedBy the saving tab's id
   * @param {import('./userdata.js').UserDataKey} key
   * @returns {number} how many tabs were told
   */
  userDataSaved(owner, savedBy, key) {
    // A tab showing several sessions has a socket on each, and is told once.
    /** @type {Set<unknown>} */
    const told = new Set();
    for (const session of this.sessions.values()) {
      for (const viewer of session.viewers) {
        if (viewer.tab === savedBy) continue;
        if (ownerOf({ ip: viewer.ip ?? "", user: viewer.user ?? "" }) !== owner)
          continue;
        const tab = viewer.tab ?? viewer;
        if (told.has(tab)) continue;
        told.add(tab);
        viewer.sendMessage({ type: "userdata", key });
      }
    }
    return told.size;
  }

  /** @returns {void} */
  closeAll() {
    for (const session of [...this.sessions.values()]) session.close();
  }
}
