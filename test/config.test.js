import test from "node:test";
import assert from "node:assert/strict";
import {
  parseJsonc,
  stripJsonc,
  validateConfig,
  loadConfig,
} from "../server/config.js";
import {
  MAX_UPLOAD_CHARS,
  parseClientMessage,
  isHostAllowed,
} from "../server/protocol.js";
import { AppError } from "../server/errors.js";

test("comments are stripped and JSON survives", () => {
  const text = `{
    // a line comment
    "a": 1, /* a block comment */
    "b": 2
  }`;
  assert.deepEqual(parseJsonc(text), { a: 1, b: 2 });
});

test("comment markers inside strings are left alone", () => {
  const text = '{"url": "http://example.com/x", "path": "/* not a comment */"}';
  assert.deepEqual(parseJsonc(text), {
    url: "http://example.com/x",
    path: "/* not a comment */",
  });
});

test("an escaped quote does not end the string early", () => {
  const text = '{"quoted": "he said \\"//\\" loudly"}';
  assert.deepEqual(parseJsonc(text), { quoted: 'he said "//" loudly' });
});

test("stripping preserves offsets so parse errors still point at the right place", () => {
  const text = '{"a": 1} // tail';
  assert.equal(stripJsonc(text).length, text.length);
});

test("trailing commas are tolerated", () => {
  assert.deepEqual(parseJsonc('{"a": [1, 2,], "b": 3,}'), { a: [1, 2], b: 3 });
});

test("a comment between a trailing comma and its brace is tolerated", () => {
  assert.deepEqual(parseJsonc('{"a": 1, // done\n}'), { a: 1 });
  assert.deepEqual(parseJsonc("[1, /* done */ ]"), [1]);
});

test("a brace inside a string does not make the comma before it trailing", () => {
  assert.deepEqual(parseJsonc('["a", "}"]'), ["a", "}"]);
});

test("the shipped config.example.jsonc parses and validates", () => {
  const config = loadConfig("config.example.jsonc");
  assert.equal(typeof config.server.port, "number");
  assert.ok(config.emulator.model >= 2 && config.emulator.model <= 5);
});

test("missing sections fall back to defaults", () => {
  const config = validateConfig({});
  assert.equal(config.server.host, "127.0.0.1");
  assert.equal(config.emulator.defaultHost, null);
  assert.equal(config.emulator.tls, true);
  assert.deepEqual(config.security.allowedHosts, []);
  // Without a proxy in front, any client could forge its own address.
  assert.equal(config.security.trustProxyHeaders, false);
  assert.equal(config.logFile, "../tn3270-data/log/tn3270-8017.log");
  assert.equal(config.logMaxBytes, 10 * 1024 * 1024);
  assert.equal(config.userDataFile, "../tn3270-data/userdata.sqlite");
});

test("each port gets a log file of its own, so blue and green never share one", () => {
  const config = validateConfig({
    server: { port: 8018 },
    logFile: "/var/log/tn3270/{port}.log",
  });
  assert.equal(config.logFile, "/var/log/tn3270/8018.log");
});

test("TLS can be disabled explicitly", () => {
  assert.equal(
    validateConfig({ emulator: { tls: false } }).emulator.tls,
    false,
  );
});

test("a wrongly typed setting is rejected with its own code", () => {
  assert.throws(
    () => validateConfig({ server: { port: "8017" } }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E1003");
      return true;
    },
  );
});

test("an out-of-range setting is rejected with its own code", () => {
  assert.throws(
    () => validateConfig({ emulator: { model: 9 } }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E1004");
      return true;
    },
  );
});

test("any emulator setting can be set, and reaches the emulator with its type", () => {
  const config = validateConfig({
    emulator: {
      settings: {
        oversize: "90x30",
        monoCase: true,
        nopSeconds: 30,
        codePage: "german",
        trace: false,
      },
    },
  });
  assert.deepEqual(config.emulator.settings, {
    oversize: "90x30",
    monoCase: true,
    nopSeconds: 30,
    saveLines: 0,
    codePage: "german",
    trace: false,
  });
});

test("a code page outside emulator.settings is rejected instead of ignored", () => {
  for (const raw of [
    { emulator: { codepage: "german" } },
    { emulator: { codePage: "german" } },
    { settings: { codePage: "german" } },
  ]) {
    assert.throws(
      () => validateConfig(raw),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E1006");
        assert.match(err.message, /emulator\.settings\.codePage/);
        return true;
      },
    );
  }
});

test("a quiet host connection is kept open with a NOP every minute, unless the config says otherwise", () => {
  assert.equal(validateConfig({}).emulator.settings.nopSeconds, 60);
  assert.deepEqual(
    validateConfig({
      emulator: { settings: { nopSeconds: 0, monoCase: true } },
    }).emulator.settings,
    { nopSeconds: 0, saveLines: 0, monoCase: true },
  );
});

test("sessions keep no scrollback unless the config asks for some", () => {
  assert.equal(validateConfig({}).emulator.settings.saveLines, 0);
  assert.equal(
    validateConfig({ emulator: { settings: { saveLines: 2000 } } }).emulator
      .settings.saveLines,
    2000,
  );
});

test("a setting the emulator does not have is refused at startup", () => {
  for (const name of [
    "noSuchSetting",
    "*nopSeconds",
    "b3270.codePage",
    "toString",
  ]) {
    assert.throws(
      () => validateConfig({ emulator: { settings: { [name]: "x" } } }),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E1005");
        return true;
      },
      `"${name}" must be refused`,
    );
  }
});

test("a setting value of the wrong type is refused at startup", () => {
  for (const settings of [
    { oversize: { x: 1 } },
    { monoCase: "true" },
    { nopSeconds: "60" },
    { codePage: 37 },
  ]) {
    assert.throws(
      () => validateConfig({ emulator: { settings } }),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E1003");
        return true;
      },
      JSON.stringify(settings),
    );
  }
});

test("a config still written for b3270 is refused rather than half-ignored", () => {
  assert.throws(
    () => validateConfig({ b3270: { model: 4 } }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E1007");
      assert.match(err.message, /emulator/);
      return true;
    },
  );
});

test("a bad log level names the values it will accept", () => {
  assert.throws(
    () => validateConfig({ logLevel: "chatty" }),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.match(err.summary, /debug, info, warn or error/);
      return true;
    },
  );
});

test("well-formed client messages are parsed", () => {
  assert.deepEqual(parseClientMessage('{"type":"action","action":"Enter"}'), {
    type: "action",
    action: "Enter",
    args: [],
  });
  assert.deepEqual(
    parseClientMessage('{"type":"action","action":"PF","args":[3]}'),
    {
      type: "action",
      action: "PF",
      args: ["3"],
    },
  );
  assert.deepEqual(parseClientMessage('{"type":"text","value":"abc"}'), {
    type: "text",
    value: "abc",
  });
  assert.throws(
    () =>
      parseClientMessage(
        JSON.stringify({ type: "text", value: "x".repeat(16385) }),
      ),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E4005");
      return true;
    },
  );
  const paste = { type: "paste", text: "a\nb" };
  assert.deepEqual(parseClientMessage(JSON.stringify(paste)), paste);
  assert.deepEqual(parseClientMessage('{"type":"disconnect"}'), {
    type: "disconnect",
  });
  assert.deepEqual(parseClientMessage('{"type":"model","model":4}'), {
    type: "model",
    model: 4,
  });
  assert.deepEqual(
    parseClientMessage('{"type":"connect","host":"mainframe:23"}'),
    {
      type: "connect",
      host: "mainframe:23",
    },
  );
  // A page whose host is locked in the config cannot name it.
  assert.deepEqual(parseClientMessage('{"type":"connect"}'), {
    type: "connect",
    host: null,
  });
  assert.deepEqual(
    parseClientMessage('{"type":"answer","viewer":"ab12cd34","allow":true}'),
    { type: "answer", viewer: "ab12cd34", allow: true },
  );
  assert.deepEqual(parseClientMessage('{"type":"stopSharing"}'), {
    type: "stopSharing",
  });
});

test("an answer without a viewer and a yes or no is refused", () => {
  for (const body of [
    { viewer: "ab12cd34" },
    { viewer: 3, allow: true },
    { allow: "yes" },
  ]) {
    assert.throws(
      () => parseClientMessage(JSON.stringify({ type: "answer", ...body })),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E4002");
        return true;
      },
    );
  }
});

test("only the four real 3270 models may be asked for", () => {
  for (const model of [1, 6, 4.5, "4", null]) {
    assert.throws(
      () => parseClientMessage(JSON.stringify({ type: "model", model })),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E4002");
        return true;
      },
      `model ${String(model)} must be refused`,
    );
  }
});

test("a paste far larger than a screen is refused", () => {
  // b3270 types a paste one character at a time; a stray log file would busy it for minutes.
  assert.throws(
    () =>
      parseClientMessage(
        JSON.stringify({ type: "paste", text: "x".repeat(16385) }),
      ),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E4003");
      return true;
    },
  );
});

test("a macro carries only actions, text, pastes and transfers, each checked like one sent alone", () => {
  const macro = {
    type: "macro",
    steps: [
      { type: "text", value: "1.3" },
      { type: "paste", text: "1.3.4" },
      { type: "action", action: "Enter", args: [] },
      { type: "transfer", hostFile: "'U.DL'", hostCommand: "TSO IND$FILE" },
    ],
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(macro)), macro);
  for (const steps of [
    undefined,
    [{ type: "connect", host: "elsewhere:23" }],
    [{ type: "action", action: "Script", args: [] }],
    [{ type: "macro", steps: [] }],
    [{ type: "transfer", hostFile: "", hostCommand: "TSO IND$FILE" }],
    [null],
  ])
    assert.throws(
      () => parseClientMessage(JSON.stringify({ type: "macro", steps })),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E4002");
        return true;
      },
      JSON.stringify(steps),
    );
});

test("an action outside the allow-list never reaches b3270", () => {
  // The allow-list is all that stands between a browser and b3270's file and program actions.
  for (const action of ["Source", "Script", "Execute", "Trace", "Quit"]) {
    assert.throws(
      () => parseClientMessage(JSON.stringify({ type: "action", action })),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E4002");
        return true;
      },
      `${action} must be refused`,
    );
  }
});

test("malformed frames are rejected rather than crashing the connection", () => {
  assert.throws(
    () => parseClientMessage("not json"),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E4001");
      return true;
    },
  );
  assert.throws(
    () => parseClientMessage("[1,2,3]"),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E4001");
      return true;
    },
  );
  assert.throws(
    () => parseClientMessage('{"type":"nonsense"}'),
    (err) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, "E4002");
      return true;
    },
  );
});

test("an empty allowedHosts list means any host, a populated one means only those", () => {
  assert.equal(isHostAllowed("anything:23", []), true);
  assert.equal(isHostAllowed("mainframe:992", ["mainframe"]), true);
  assert.equal(isHostAllowed("mainframe:992", ["mainframe:992"]), true);
  assert.equal(isHostAllowed("elsewhere:23", ["mainframe"]), false);
});

test("single sign-on is on only when asked for and with every key it needs, and says which are missing", () => {
  const dcas = {
    host: "zos.example.com",
    applid: "TSO",
    certFile: "client.crt",
    keyFile: "client.key",
  };
  const logon = { readyText: "USERID", doneText: "READY", sso: true, dcas };

  const complete = validateConfig({
    security: { trustProxyHeaders: true },
    logon,
  }).logon;
  assert.equal(complete.sso, true);
  assert.deepEqual(complete.dcas, { ...dcas, port: 8990, caFile: "" });
  assert.deepEqual(complete.ssoMissing, []);

  const partial = validateConfig({
    logon: {
      readyText: "USERID",
      sso: true,
      dcas: { host: "zos.example.com" },
    },
  }).logon;
  assert.equal(partial.sso, false);
  assert.deepEqual(partial.ssoMissing, [
    "logon.doneText",
    "logon.dcas.applid",
    "logon.dcas.certFile",
    "logon.dcas.keyFile",
    "security.trustProxyHeaders",
  ]);

  const switchedOff = validateConfig({
    security: { trustProxyHeaders: true },
    logon: { ...logon, sso: false },
  }).logon;
  assert.equal(switchedOff.sso, false, "a complete dcas stays unused");
  assert.deepEqual(switchedOff.ssoMissing, []);

  const asked = validateConfig({ logon: { sso: true } }).logon;
  assert.ok(asked.ssoMissing.includes("logon.dcas.host"));

  const none = validateConfig({}).logon;
  assert.equal(none.sso, false);
  assert.deepEqual(none.ssoMissing, [], "nothing set is nothing to warn about");
  assert.equal(none.readyText, "");
});

test("single sign-on with a PassTicket key needs no DCAS, only the application", () => {
  const logon = { readyText: "USERID", doneText: "READY", sso: true };
  const local = validateConfig({
    security: { trustProxyHeaders: true },
    logon: { ...logon, passticket: { applid: "TSO", keyFile: "tso.key" } },
  }).logon;
  assert.equal(local.sso, true);
  assert.deepEqual(local.passticket, {
    applid: "TSO",
    keyFile: "tso.key",
    type: "legacy",
  });

  const noApplid = validateConfig({
    security: { trustProxyHeaders: true },
    logon: { ...logon, passticket: { keyFile: "tso.key", type: "mixed" } },
  }).logon;
  assert.equal(noApplid.sso, false);
  assert.deepEqual(noApplid.ssoMissing, ["logon.passticket.applid"]);

  assert.throws(
    () => validateConfig({ logon: { passticket: { type: "lower" } } }),
    /\[E1004\].*logon\.passticket\.type/,
  );
});

test("a transfer names a data set and a command that fit on one line, and an upload carries its text", () => {
  const transfer = {
    type: "transfer",
    hostFile: "'USER.DATA(MEM)'",
    hostCommand: "TSO IND\\e005BFILE",
  };
  assert.deepEqual(parseClientMessage(JSON.stringify(transfer)), transfer);
  const upload = { ...transfer, id: 7, upload: "LINE 1\nLINE 2\n" };
  assert.deepEqual(parseClientMessage(JSON.stringify(upload)), upload);
  assert.deepEqual(parseClientMessage('{"type":"transferCancel"}'), {
    type: "transferCancel",
  });
  for (const body of [
    { hostCommand: "IND$FILE" },
    { hostFile: "", hostCommand: "IND$FILE" },
    { hostFile: "A\nB", hostCommand: "IND$FILE" },
    { hostFile: "A", hostCommand: "X".repeat(81) },
    { hostFile: "A", hostCommand: 5 },
    { hostFile: "A", hostCommand: "IND$FILE", upload: 5 },
    { hostFile: "A", hostCommand: "IND$FILE", id: 0 },
    { hostFile: "A", hostCommand: "IND$FILE", id: "1" },
    {
      hostFile: "A",
      hostCommand: "IND$FILE",
      upload: "X".repeat(MAX_UPLOAD_CHARS + 1),
    },
  ]) {
    assert.throws(
      () => parseClientMessage(JSON.stringify({ type: "transfer", ...body })),
      (err) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, "E4002");
        return true;
      },
      JSON.stringify(body),
    );
  }
});
