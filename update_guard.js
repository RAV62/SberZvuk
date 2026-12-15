'use strict';

// v0.1.17: безопасное применение самообновления.
// Проверяет синтаксис JS/JSON до записи и умеет откатить уже записанные файлы.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');

function gitBlobSha(body) {
  var buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return crypto.createHash('sha1').update('blob ' + buf.length + '\u0000').update(buf).digest('hex');
}

function bodyText(body) {
  return Buffer.isBuffer(body) ? body.toString('utf8') : String(body);
}

function safeTarget(root, file) {
  var rootAbs = path.resolve(root);
  var target = path.resolve(rootAbs, file);
  if (target !== rootAbs && target.indexOf(rootAbs + path.sep) !== 0) {
    throw new Error('Недопустимый путь в обновлении: ' + file);
  }
  return target;
}

function validateFiles(files) {
  (files || []).forEach(function (r) {
    var file = String(r.file || '');
    if (!file) { throw new Error('Пустое имя файла в обновлении'); }
    if (/\.js$/i.test(file)) {
      // Синтаксическая проверка без выполнения кода.
      new vm.Script(bodyText(r.body), { filename: file });
    } else if (/\.json$/i.test(file)) {
      JSON.parse(bodyText(r.body));
    }
  });
}

// Применяет файлы и возвращает объект с rollback(). Если запись сорвалась,
// уже применённые файлы восстанавливаются из .bak.
function applyFiles(root, files) {
  var list = files || [];
  list.forEach(function (r) { safeTarget(root, r.file); });
  validateFiles(list);

  var records = [];
  var rolledBack = false;

  function rollback() {
    if (rolledBack) { return; }
    rolledBack = true;
    for (var i = records.length - 1; i >= 0; i--) {
      var rec = records[i];
      try {
        if (rec.existed) {
          fs.copyFileSync(rec.backup, rec.target);
          if (rec.mode !== null) { fs.chmodSync(rec.target, rec.mode); }
        } else {
          try { fs.unlinkSync(rec.target); } catch (e) { if (e.code !== 'ENOENT') { throw e; } }
        }
      } catch (e) {
        // Продолжаем откатывать остальные файлы, даже если один не удалось вернуть.
      }
    }
  }

  try {
    list.forEach(function (r) {
      var target = safeTarget(root, r.file);
      var existed = fs.existsSync(target);
      var backup = target + '.bak';
      var mode = existed ? (fs.statSync(target).mode & 0o777) : null;
      if (existed) { fs.copyFileSync(target, backup); }
      records.push({ file: r.file, target: target, backup: backup, existed: existed, mode: mode });
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, r.body);
      if (/\.sh$/i.test(r.file)) {
        fs.chmodSync(target, 0o755);
      } else if (existed) {
        if (mode !== null) { fs.chmodSync(target, mode); }
      }
    });
  } catch (e) {
    rollback();
    throw e;
  }

  return {
    written: list.length,
    rollback: rollback
  };
}

module.exports = {
  gitBlobSha: gitBlobSha,
  validateFiles: validateFiles,
  applyFiles: applyFiles
};
