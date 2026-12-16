'use strict';

// Общий модуль обновления Volumio-плагинов RAV62.
// Работает без .git: список файлов берёт из GitHub API, содержимое — из raw,
// проверяет git-blob SHA-1, валидирует JS/JSON через update_guard.js и умеет
// откатить уже записанные файлы.

const fs = require('fs');
const path = require('path');
const https = require('https');
const url = require('url');
const crypto = require('crypto');
const childProcess = require('child_process');
const UpdateGuard = require('./update_guard.js');

function noop() {}

function normalizeRepoPath(p) {
	return String(p || '').replace(/^\/+|\/+$/g, '');
}

function compareVersions(a, b) {
	const parse = function (v) {
		return String(v || '').trim().replace(/^v/i, '').split('.').map(function (x) {
			return parseInt(x, 10) || 0;
		});
	};
	const x = parse(a);
	const y = parse(b);
	const len = Math.max(x.length, y.length);
	for (let i = 0; i < len; i++) {
		const xi = x[i] || 0;
		const yi = y[i] || 0;
		if (xi > yi) return 1;
		if (xi < yi) return -1;
	}
	return 0;
}

function gitBlobSha(body) {
	return UpdateGuard.gitBlobSha(body);
}

function encodePath(p) {
	return String(p || '').split('/').map(function (part) {
		return encodeURIComponent(part);
	}).join('/');
}

function readPackageVersion(root) {
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
		return pkg.version || '0.0.0';
	} catch (e) {
		return '0.0.0';
	}
}

function requestBuffer(targetUrl, options, cb, redirects) {
	const opts = options || {};
	let settled = false;
	const finish = function (err, buf, res) {
		if (settled) return;
		settled = true;
		cb(err, buf, res);
	};
	let req;
	try {
		req = https.get(targetUrl, {
			headers: {
				'User-Agent': opts.userAgent || 'VolumioPluginUpdater/1.0',
				'Accept': opts.accept || '*/*'
			}
		}, function (res) {
			const code = res.statusCode || 0;
			if ((code === 301 || code === 302 || code === 303 || code === 307 || code === 308) &&
				res.headers.location && (redirects || 0) < 3) {
				res.resume();
				requestBuffer(url.resolve(targetUrl, res.headers.location), opts, cb, (redirects || 0) + 1);
				return;
			}
			const chunks = [];
			let size = 0;
			res.on('data', function (c) {
				size += c.length;
				if (size > (opts.maxBytes || 8 * 1024 * 1024)) {
					req.destroy();
					finish(new Error('Файл с GitHub слишком большой'));
					return;
				}
				chunks.push(c);
			});
			res.on('end', function () {
				if (code >= 200 && code < 300) {
					finish(null, Buffer.concat(chunks), res);
				} else {
					finish(new Error('HTTP ' + code));
				}
			});
			res.on('error', function (e) { finish(e); });
		});
		req.setTimeout(opts.timeout || 20000, function () {
			req.destroy();
			finish(new Error('Таймаут запроса к GitHub'));
		});
		req.on('error', function (e) { finish(e); });
	} catch (e) {
		finish(e);
	}
}

function createUpdater(options) {
	const opts = options || {};
	const repo = String(opts.repo || '').replace(/\.git$/, '').replace(/^.*github\.com[\/:]/, '');
	const repoPath = normalizeRepoPath(opts.repoPath);
	const root = opts.root || path.resolve(__dirname, '..');
	const userAgent = opts.userAgent || 'VolumioPluginUpdater/1.0';
	const logger = opts.logger || { info: noop, warn: noop, error: noop };
	const branches = (Array.isArray(opts.branches) ? opts.branches : [opts.branch || 'main'])
		.filter(Boolean).slice();
	if (opts.fallbackMaster !== false && branches.indexOf('master') === -1) branches.push('master');
	const skipFiles = opts.skipFiles || [];
	const skipPrefixes = opts.skipPrefixes || [];
	const binaryPrefixes = opts.binaryPrefixes || [];
	const optionalPrefixes = opts.optionalPrefixes || [];
	const maxFileBytes = opts.maxFileBytes || 8 * 1024 * 1024;
	const restartDelay = typeof opts.restartDelay === 'number' ? opts.restartDelay : 5000;

	function log(level, msg) {
		try {
			if (logger[level]) logger[level]('[plugin-update] ' + msg);
		} catch (e) {}
	}

	function isSkipped(file) {
		if (skipFiles.indexOf(file) !== -1) return true;
		if (skipPrefixes.some(function (p) { return file === p || file.indexOf(p) === 0; })) return true;
		if (typeof opts.shouldSkip === 'function' && opts.shouldSkip(file)) return true;
		return false;
	}

	function isBinary(file) {
		if (typeof opts.isBinary === 'function') return !!opts.isBinary(file);
		return binaryPrefixes.some(function (p) { return file === p || file.indexOf(p) === 0; });
	}

	function isOptional(file) {
		return optionalPrefixes.some(function (p) { return file === p || file.indexOf(p) === 0; });
	}

	function remotePath(filePath) {
		return (repoPath ? repoPath + '/' : '') + filePath;
	}

	function rawUrl(branch, filePath) {
		return 'https://raw.githubusercontent.com/' + repo + '/' + encodeURIComponent(branch) + '/' + encodePath(remotePath(filePath));
	}

	function apiUrl(branch) {
		return 'https://api.github.com/repos/' + repo + '/git/trees/' + encodeURIComponent(branch) + '?recursive=1';
	}

	function fetchRawOnBranch(branch, filePath, cb) {
		requestBuffer(rawUrl(branch, filePath), {
			userAgent: userAgent,
			maxBytes: maxFileBytes,
			accept: 'application/octet-stream'
		}, function (err, buf) {
			if (err) { cb(err); return; }
			cb(null, buf);
		});
	}

	function fetchRaw(filePath, cb) {
		let i = 0;
		let lastErr = null;
		const next = function () {
			if (i >= branches.length) {
				cb(lastErr || new Error('Не удалось скачать ' + filePath));
				return;
			}
			const br = branches[i++];
			fetchRawOnBranch(br, filePath, function (err, buf) {
				if (err) { lastErr = err; next(); return; }
				cb(null, buf, br);
			});
		};
		next();
	}

	function getTreeOnBranch(branch, cb) {
		requestBuffer(apiUrl(branch), {
			userAgent: userAgent,
			maxBytes: 8 * 1024 * 1024,
			accept: 'application/vnd.github+json'
		}, function (err, buf) {
			if (err) { cb(err); return; }
			let data;
			try {
				data = JSON.parse(buf.toString('utf8'));
			} catch (e) {
				cb(new Error('GitHub вернул некорректный список файлов'));
				return;
			}
			if (data.truncated) {
				cb(new Error('Список файлов GitHub усечён'));
				return;
			}
			const prefix = repoPath ? repoPath + '/' : '';
			const files = [];
			(data.tree || []).forEach(function (t) {
				if (!t || t.type !== 'blob' || !t.path) return;
				if (prefix && t.path.indexOf(prefix) !== 0) return;
				const rel = prefix ? t.path.slice(prefix.length) : t.path;
				if (!rel) return;
				files.push({ file: rel, sha: t.sha || null, size: t.size || 0 });
			});
			cb(null, { branch: branch, files: files });
		});
	}

	function getTree(cb) {
		let i = 0;
		let lastErr = null;
		const next = function () {
			if (i >= branches.length) {
				cb(lastErr || new Error('Не удалось получить список файлов GitHub'));
				return;
			}
			const br = branches[i++];
			getTreeOnBranch(br, function (err, tree) {
				if (err) { lastErr = err; next(); return; }
				cb(null, tree);
			});
		};
		next();
	}

	function readLocalPackage() {
		try {
			return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
		} catch (e) {
			return {};
		}
	}

	function checkForUpdate(cb) {
		const localVersion = readPackageVersion(root);
		fetchRaw('package.json', function (err, buf, branch) {
			if (err) { cb(err); return; }
			let pkg;
			try {
				pkg = JSON.parse(buf.toString('utf8'));
			} catch (e) {
				cb(new Error('GitHub вернул некорректный package.json'));
				return;
			}
			const remoteVersion = pkg.version || '0.0.0';
			cb(null, {
				repo: repo,
				repoPath: repoPath,
				branch: branch,
				localVersion: localVersion,
				remoteVersion: remoteVersion,
				version: remoteVersion,
				releaseDate: pkg.releaseDate || '',
				package: pkg,
				updateAvailable: compareVersions(remoteVersion, localVersion) > 0
			});
		});
	}

	function safeLocalPath(file) {
		const rootAbs = path.resolve(root);
		const target = path.resolve(rootAbs, file);
		if (target !== rootAbs && target.indexOf(rootAbs + path.sep) !== 0) {
			throw new Error('Недопустимый путь в обновлении: ' + file);
		}
		return target;
	}

	function scheduleRestart() {
		setTimeout(function () {
			childProcess.exec('sudo systemctl restart volumio', function (err) {
				if (err) log('error', 'перезапуск Volumio не удался: ' + (err.message || err));
			});
		}, restartDelay);
	}

	function update(cb) {
		let finished = false;
		const done = function (err, result) {
			if (finished) return;
			finished = true;
			cb(err, result);
		};
		getTree(function (errTree, tree) {
			if (errTree) { done(errTree); return; }
			const branch = tree.branch;
			fetchRawOnBranch(branch, 'package.json', function (errPkg, pkgBuf) {
				if (errPkg) { done(errPkg); return; }
				let remotePkg;
				try {
					remotePkg = JSON.parse(pkgBuf.toString('utf8'));
				} catch (e) {
					done(new Error('GitHub вернул некорректный package.json'));
					return;
				}
				const remoteVersion = remotePkg.version || '0.0.0';
				const shaMap = {};
				(tree.files || []).forEach(function (t) { shaMap[t.file] = t.sha; });
				const expectedPkgSha = shaMap['package.json'];
				if (expectedPkgSha && gitBlobSha(pkgBuf) !== expectedPkgSha) {
					done(new Error('SHA-1 package.json не совпал с GitHub'));
					return;
				}
				const queued = [];
				(tree.files || []).forEach(function (t) {
					if (isSkipped(t.file)) return;
					let localSha = null;
					try {
						localSha = gitBlobSha(fs.readFileSync(safeLocalPath(t.file)));
					} catch (e) { localSha = null; }
					if (t.sha && localSha && t.sha === localSha) {
						log('info', 'без изменений: ' + t.file);
						return;
					}
					queued.push(t);
				});
				// package.json уже скачан и сверен выше; не качаем его второй раз.
				const packageItem = queued.find(function (t) { return t.file === 'package.json'; });
				const fetched = [];
				const queue = queued.filter(function (t) { return t.file !== 'package.json'; });
				if (packageItem) fetched.push({ file: 'package.json', body: pkgBuf });

				if (!queue.length && !fetched.length) {
					done(null, {
						updated: false,
						version: remoteVersion,
						branch: branch,
						written: 0,
						files: [],
						restartScheduled: false
					});
					return;
				}
				const total = queue.length + fetched.length;
				let index = 0;

				const nextText = function () {
					if (!queue.length) {
						applyNow();
						return;
					}
					const t = queue.shift();
					index++;
					if (typeof opts.onProgress === 'function') {
						try { opts.onProgress({ phase: 'download', file: t.file, index: index, total: total }); } catch (eP) {}
					}
					fetchRawOnBranch(branch, t.file, function (errF, buf) {
						if (errF) {
							if (isOptional(t.file)) {
								log('warn', 'необязательный файл не скачался: ' + t.file + ' — ' + (errF.message || errF));
								nextText();
								return;
							}
							done(new Error(t.file + ': ' + (errF.message || errF)));
							return;
						}
						if (t.sha && gitBlobSha(buf) !== t.sha) {
							done(new Error('SHA-1 не совпал с GitHub: ' + t.file));
							return;
						}
						if (!buf || !buf.length) {
							if (!isBinary(t.file)) {
								done(new Error('Пустой ответ с GitHub: ' + t.file));
								return;
							}
						}
						fetched.push({
							file: t.file,
							body: isBinary(t.file) ? buf : buf.toString('utf8')
						});
						log('info', 'скачан ' + t.file + ' (' + buf.length + ' байт)');
						nextText();
					});
				};

				const applyNow = function () {
					let tx;
					try {
						tx = UpdateGuard.applyFiles(root, fetched);
					} catch (eA) {
						done(new Error('проверка/запись файлов: ' + (eA.message || eA)));
						return;
					}
					log('info', 'записано файлов: ' + tx.written + ', версия ' + remoteVersion);
					if (typeof opts.onApplied === 'function') {
						try { opts.onApplied({ files: fetched, version: remoteVersion, transaction: tx }); } catch (eO) {
							log('warn', 'onApplied: ' + (eO.message || eO));
						}
					}
					const names = fetched.map(function (r) { return r.file; });
					const finishSuccess = function (installRan) {
						const result = {
							updated: true,
							version: remoteVersion,
							branch: branch,
							written: tx.written,
							files: names,
							installRan: !!installRan,
							restartScheduled: false
						};
						if (opts.restart !== false) {
							scheduleRestart();
							result.restartScheduled = true;
						}
						done(null, result);
					};
					if (opts.runInstall) {
						const installPath = path.join(root, opts.installScript || 'install.sh');
						if (!fs.existsSync(installPath)) {
							log('warn', 'install.sh не найден — зависимости не проверялись');
							finishSuccess(false);
							return;
						}
						childProcess.execFile('/bin/bash', [installPath], {
							cwd: root,
							timeout: 120000,
							maxBuffer: 4 * 1024 * 1024
						}, function (errI, stdout, stderr) {
							if (errI) {
								log('error', 'install.sh: ' + (errI.message || errI) +
									(stderr ? ' / ' + String(stderr).trim().slice(-1000) : ''));
								tx.rollback();
								const errRoll = new Error('install.sh завершился с ошибкой, файлы возвращены');
								errRoll.rolledBack = true;
								done(errRoll);
								return;
							}
							if (stdout) log('info', 'install.sh: ' + String(stdout).trim().slice(-1000));
							if (stderr) log('info', 'install.sh stderr: ' + String(stderr).trim().slice(-1000));
							finishSuccess(true);
						});
					} else {
						finishSuccess(false);
					}
				};

				nextText();
			});
		});
	}

	return {
		repo: repo,
		repoPath: repoPath,
		root: root,
		checkForUpdate: checkForUpdate,
		update: update,
		readLocalPackage: readLocalPackage,
		compareVersions: compareVersions
	};
}

module.exports = {
	createUpdater: createUpdater,
	compareVersions: compareVersions,
	gitBlobSha: gitBlobSha,
	UpdateGuard: UpdateGuard
};
