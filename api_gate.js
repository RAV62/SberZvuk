'use strict';

// v0.1.10: последовательный шлюз для запросов к API Звука.
// При антиботе делает полную паузу без запросов, отменяет очередь и
// повторяет только исходный запрос один раз. Это не даёт постоянными
// повторами поддерживать блокировку IP.

function ApiGate(logger, options) {
  options = options || {};
  this.logger = logger || console;
  this.minGapMs = options.minGapMs !== undefined ? options.minGapMs : 350;
  this.minDelayMs = options.minDelayMs !== undefined ? options.minDelayMs : 1000;
  this.quietMs = options.quietMs !== undefined ? options.quietMs : 60000;
  this.jitter = options.jitter !== undefined ? options.jitter : 0.15;
  this.maxRetryAfterMs = options.maxRetryAfterMs || 300000;
  this.onRetry = options.onRetry || null;
  this.queue = [];
  this.busy = false;
  this.timer = null;
  this.nextStartAt = 0;
  this.quietUntil = 0;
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
  var text = this._bodyText(res).replace(/^\uFEFF/, '').replace(/^\s+/, '');
  if (text) { return text.charAt(0) === '<'; }
  var ct = String(this._header(res, 'content-type') || '').toLowerCase();
  return ct.indexOf('text/html') >= 0;
};

ApiGate.prototype._looksNonJson = function (res) {
  var text = this._bodyText(res).replace(/^\uFEFF/, '').replace(/^\s+/, '');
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

ApiGate.prototype._quietDelay = function (res) {
  var base = this.quietMs;
  var ra = res ? this._retryAfterMs(res) : null;
  if (ra !== null) { base = Math.max(base, ra); }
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

ApiGate.prototype._abortError = function () {
  var e = new Error('Звук временно ограничил запросы — повторите позже');
  e.code = 'ZVUK_TRANSIENT';
  e.aborted = true;
  return e;
};

ApiGate.prototype._abortQueue = function () {
  var self = this;
  var jobs = self.queue.splice(0);
  jobs.forEach(function (job) {
    try { job.reject(self._abortError()); } catch (e) {}
  });
  if (jobs.length) {
    self.logger.info('ZVUK: антибот — отменено ожидающих запросов: ' + jobs.length);
  }
  return jobs.length;
};

ApiGate.prototype._noteQuiet = function (res, err, delay, label, aborted) {
  var sec = Math.max(1, Math.round(delay / 1000));
  var reason = res && res.statusCode
    ? ('HTTP ' + res.statusCode)
    : (err && err.message ? err.message : 'сеть');
  this.logger.warn('ZVUK: временная ошибка API (' + reason + ') в ' + label +
    ' — пауза ' + sec + ' с, затем одна повторная попытка' +
    (aborted ? ', отменено ожидающих: ' + aborted : ''));
  if (this.onRetry) {
    try { this.onRetry({ label: label, status: res && res.statusCode, error: err, delay: delay, attempt: 1 }); } catch (e) {}
  }
};

ApiGate.prototype._sleep = function (ms) {
  return new Promise(function (resolve) { setTimeout(resolve, ms); });
};

// allowDuringQuiet используется только для одиночной повторной попытки.
ApiGate.prototype._enqueue = function (fn, allowDuringQuiet) {
  var self = this;
  return new Promise(function (resolve, reject) {
    if (!allowDuringQuiet && Date.now() < self.quietUntil) {
      reject(self._abortError());
      return;
    }
    self.queue.push({ fn: fn, resolve: resolve, reject: reject });
    self._pump();
  });
};

ApiGate.prototype._pump = function () {
  var self = this;
  if (self.busy || !self.queue.length) { return; }
  var now = Date.now();
  var readyAt = Math.max(self.quietUntil, self.nextStartAt);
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

ApiGate.prototype._enterQuiet = function (res, err, label) {
  var delay = this._quietDelay(res);
  this.quietUntil = Math.max(this.quietUntil, Date.now() + delay);
  var aborted = this._abortQueue();
  this._noteQuiet(res, err, delay, label, aborted);
  return delay;
};

// once() должна вернуть Promise<{statusCode, headers, body}>.
// Успешный HTTP-ответ (включая 401/403/404) возвращается как есть.
// Временная ошибка: тишина quietMs, отмена очереди и одна повторная попытка.
ApiGate.prototype.run = function (once, label) {
  var self = this;
  label = label || 'request';

  function attempt(isProbe) {
    return self._enqueue(once, isProbe).then(function (res) {
      if (!self.isTransientResponse(res)) { return res; }
      var delay = self._enterQuiet(res, null, label);
      if (isProbe) { throw self._transientError(res, label); }
      return self._sleep(delay).then(function () { return attempt(true); });
    }, function (err) {
      if (!self._isTransientError(err) || (err && err.aborted)) { throw err; }
      var delay2 = self._enterQuiet(null, err, label);
      if (isProbe) { throw self._transientError(null, label, err); }
      return self._sleep(delay2).then(function () { return attempt(true); });
    });
  }

  return attempt(false);
};

module.exports = ApiGate;
