
function P(then) { this._then = then; }
P.prototype.then = function (fn) {
  var d = defer(); var self = this;
  process.nextTick(function () { try { d.resolve(fn(self._val)); } catch (e) { d.reject(e); } });
  d.promise._val = self._val;
  return d.promise;
};
P.prototype.fail = function (fn) { var d = defer(); var self = this; process.nextTick(function () { fn(self._err); }); return d.promise; };
P.prototype.fin = function (fn) { var d = defer(); process.nextTick(function () { fn(); d.resolve(); }); return d.promise; };
P.prototype.catch = P.prototype.fail;
function defer() { var o = {}; var pr = new P(function (v) {}); o.promise = pr; o.resolve = function (v) { pr._val = v; pr._resolved = true; }; o.reject = function (e) { pr._err = e; pr._rejected = true; }; return o; }
module.exports = { defer: defer, resolve: function (v) { var d = defer(); d.resolve(v); return d.promise; }, reject: function (e) { var d = defer(); d.reject(e); return d.promise; } };
