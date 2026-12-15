'use strict';

// v0.1.9: последовательный шлюз для запросов к API Звука.
// Не даёт параллельным запросам устраивать всплеск, а при антиботе
// выдерживает паузу и повторяет только временные ошибки.

function ApiGate(logger, options) {
  options = options || {};
  this.logger = logger || console;
  this.minGapMs = options.minGapMs !== undefined ? options.minGapMs : 350;
  this.minDelayMs = options.minDelayMs !== undefined ? options.minDelayMs : 1000;
  this.delays = options.delays || [10000, 30000, 60000, 120000];
  this.jitter = options.jitter !== undefined ? options.jitter : 0.2;
  this.maxRetryAfterMs = options.maxRetryAfterMs || 300000;
  this.onRetry = options.onRetry || null;
  this.queue = [];
  this.busy = false;
  this.timer = null;
  this.nextStartAt = 0;
  this.cooldownUntil = 0;
}

ApiGate.prototype._header = function (res, name) {
  var h = (res && res.headers) || {};
  var low = String(name).toLowerCase();
  for (var k in h) {
    if (String(k).toLowerCase() === low) { return h[k]; }
  }
  return undefined;
};

ApiGate.prototype._bodyText = function (res) {
  var b = res && res.body;
  if (typeof b === 'string') { return b; }
  if (b && typeof b.toString === 'function') { return b.toString('utf8'); }
  return '';
};

ApiGate.prototype._looksHtml = function (res) {
  var ct = String(this._header(res, 'content-type') || '').toLowerCase();
  if (ct.indexOf('text/html') >= 0) { return true; }
  var text = this._bodyText(res).replace(/^\s+/, '');
  return /^<!doctype\s+html|^<html|^<head|^<body/i.test(text);
};

ApiGate.prototype._looksNonJson = function (res) {
  var text = this._bodyText(res).replace(/^\s+/, '');
  if (!text) { return false; }
  if (this._looksHtml(res)) { return true; }
  var c = text.charAt(0);
  return c !== '{' && c !== '[';
};

ApiGate.prototype.isTransientResponse = function (res) {
  if (!res) { return false; }
  var sc = Number(res.statusCode) || 0;
  if (sc === 401) { return false; } // неверный токен не повторяем
  if (sc === 403) { return this._looksHtml(res); } // 403 JSON — отказ доступа, HTML — антибот
  if (sc === 418 || sc === 429 || (sc >= 500 && sc < 600)) { return true; }
  if (sc >= 400) { return false; } // 400/404 и прочие не временные
  if (this._looksHtml(res)) { return true; }
  if (sc === 200 && this._looksNonJson(res)) { return true; }
  return false;
};

ApiGate.prototype._retryAfterMs = function (res) {
  var v = this._header(res, 'retry-after');
  if (v === undefined || v === null || v === '') { return null; }
  var s = String(v).trim();
  var ms = null;
  if (/^\d+$/.test(s)) {
    ms = parseInt(s, 10) * 1000;
  } else {
    var t = Date.parse(s);
    if (!isNaN(t)) { ms = t - Date.now(); }
  }
  if (ms === null) { return null; }
  return Math.max(0, Math.min(this.maxRetryAfterMs, ms));
};

ApiGate.prototype._delayFor = function (res, failures) {
  var base = null;
  if (res) { base = this._retryAfterMs(res); }
  if (base === null) {
    base = this.delays[Math.min(failures, this.delays.length - 1)] || 30000;
  }
  if (this.jitter > 0) {
    base = base * (1 + (Math.random() * 2 - 1) * this.jitter);
  }
  return Math.max(this.minDelayMs, Math.round(base));
};

ApiGate.prototype._isTransientError = function (err) {
  if (err && (err.code === 'ZVUK_AUTH' || err.code === 'ZVUK_NO_RETRY')) { return false; }
  return true;
};

ApiGate.prototype._transientError = function (res, label, cause) {
  var msg = 'Звук временно ограничил запросы';
  if (res && res.statusCode) { msg += ' (HTTP ' + res.statusCode + ')'; }
  msg += ' — повторите позже';
  var e = new Error(msg);
  e.code = 'ZVUK_TRANSIENT';
  if (res && res.statusCode) { e.statusCode = res.statusCode; }
  if (cause) { e.cause = cause; }
  return e;
};

ApiGate.prototype._noteRetry = function (res, err, delay, attempt, label) {
  var sec = Math.max(1, Math.round(delay / 1000));
  var reason = res && res.statusCode
    ? ('HTTP ' + res.statusCode)
    : (err && err.message ? err.message : 'сеть');
  this.logger.warn('ZVUK: временная ошибка API (' + reason + ') в ' + label +
    ' — повтор через ' + sec + ' с, попытка ' + attempt + '/' + (this.delays.length + 1));
  if (this.onRetry) {
    try { this.onRetry({ label: label, status: res && res.statusCode, error: err, delay: delay, attempt: attempt }); } catch (e) {}
  }
};

ApiGate.prototype._sleep = function (ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
};

ApiGate.prototype._enqueue = function (fn) {
  var self = this;
  return new Promise(function (resolve, reject) {
    self.queue.push({ fn: fn, resolve: resolve, reject: reject });
    self._pump();
  });
};

ApiGate.prototype._pump = function () {
  var self = this;
  if (self.busy || !self.queue.length) { return; }
  var now = Date.now();
  var readyAt = Math.max(self.cooldownUntil, self.nextStartAt);
  if (now < readyAt) {
    if (!self.timer) {
      self.timer = setTimeout(function () {
        self.timer = null;
        self._pump();
      }, readyAt - now);
    }
    return;
  }
  if (self.timer) { clearTimeout(self.timer); self.timer = null; }
  var job = self.queue.shift();
  self.busy = true;
  self.nextStartAt = now + self.minGapMs;
  Promise.resolve().then(function () { return job.fn(); }).then(job.resolve, job.reject).then(function () {
    self.busy = false;
    self._pump();
  });
};

// once() должна вернуть Promise<{statusCode, headers, body}>.
// Успешный HTTP-ответ (включая 401/403/404) возвращается как есть;
// временные ответы и сетевые ошибки повторяются, после лимита — ZVUK_TRANSIENT.
ApiGate.prototype.run = function (once, label) {
  var self = this;
  label = label || 'request';
  var failures = 0;

  function attempt() {
    return self._enqueue(once).then(function (res) {
      if (!self.isTransientResponse(res)) { return res; }
      if (failures >= self.delays.length) {
        self.cooldownUntil = Math.max(self.cooldownUntil, Date.now() + 30000);
        throw self._transientError(res, label);
      }
      var delay = self._delayFor(res, failures);
      failures++;
      self._noteRetry(res, null, delay, failures, label);
      self.cooldownUntil = Math.max(self.cooldownUntil, Date.now() + delay);
      return self._sleep(delay).then(attempt);
    }, function (err) {
      if (!self._isTransientError(err)) { throw err; }
      if (failures >= self.delays.length) {
        self.cooldownUntil = Math.max(self.cooldownUntil, Date.now() + 30000);
        throw self._transientError(null, label, err);
      }
      var delay = self._delayFor(null, failures);
      failures++;
      self._noteRetry(null, err, delay, failures, label);
      self.cooldownUntil = Math.max(self.cooldownUntil, Date.now() + delay);
      return self._sleep(delay).then(attempt);
    });
  }

  return attempt();
};

module.exports = ApiGate;
