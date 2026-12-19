import { replaceExactCount, replaceExactOnce } from './patch-primitives'

/** Patch the pinned community `registry.js` module with PX persistence, preset and session hooks. */
export function patchQqRegistryModule(original: string): string {
  let code = original
  const replace = (from: string, to: string) => {
    code = replaceExactOnce(
      code,
      from,
      to,
      'QQ compatibility anchor mismatch: registry.js: ' + from.slice(0, 70)
    )
  }
  replace(
    "if (headerCwd !== this.effectiveCwd(chatId)) {\n                    this.deps.log('debug', 'workspace attach skipped:",
    "if (headerCwd !== this.effectiveCwd(chatId) && !this.deps.px.isManagedWorkspace(headerCwd)) {\n                    this.deps.log('debug', 'workspace attach skipped:"
  )
  replace(
    'effectiveCwd(chatId) {',
    'effectiveCwd(chatId) {\n        if (chatId && this.deps.px.preset(chatId)) return this.deps.px.workspace(chatId);'
  )
  code = "import { qqAtomicText, qqReadMetadata } from './px-persistence.js';\n" + code
  replace(
    'export class ChatRegistry {',
    `export class ChatRegistry {
    pxWrites = Promise.resolve();
    pxReadBlocked = false;
    async pxRead(file, kind) {
        try { return await qqReadMetadata(file, kind); }
        catch (error) {
            if (error.code !== 'ENOENT') { this.pxReadBlocked = true; this.deps.px.persistenceError(error); }
            throw error;
        }
    }
    pxQueueWrite(work) {
        const pending = this.pxWrites.then(() => {
            if (this.pxReadBlocked) throw Error('QQ 接续记录不可读，原文件已保留；请恢复后重新启用 QQ 组件');
            return work();
        });
        this.pxWrites = pending.catch(error => this.deps.px.persistenceError(error));
        return pending;
    }
    async pxFlush() {
        await this.saveRetired();
        await this.saveSwitchable();
        await this.saveMapping();
    }`
  )
  code = replaceExactCount(
    code,
    "await readFile(this.mappingPath(), 'utf8')",
    "await this.pxRead(this.mappingPath(), 'mapping')",
    2,
    'QQ compatibility anchor mismatch: registry.js: mapping read'
  )
  for (const kind of ['retired', 'switchable']) {
    replace(
      'await readFile(this.' + kind + "Path(), 'utf8')",
      'await this.pxRead(this.' + kind + "Path(), '" + kind + "')"
    )
  }
  for (const method of ['saveMapping', 'saveRetired', 'saveSwitchable']) {
    replace(
      'async ' + method + '() {',
      method +
        '() { return this.pxQueueWrite(() => this.px' +
        method +
        '()); }\n    async px' +
        method +
        '() {'
    )
  }
  replace(
    "await writeFile(this.mappingPath(), serialized, 'utf8');",
    'await qqAtomicText(this.mappingPath(), serialized);'
  )
  replace(
    "const tmpPath = this.retiredPath() + '.tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);\n            await writeFile(tmpPath, JSON.stringify(Array.from(this.retiredSessionIds), null, 2), 'utf8');\n            await rename(tmpPath, this.retiredPath());",
    'await qqAtomicText(this.retiredPath(), JSON.stringify(Array.from(this.retiredSessionIds), null, 2));'
  )
  replace(
    "const tmpPath = this.switchablePath() + '.tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);\n            await writeFile(tmpPath, JSON.stringify(payload, null, 2), 'utf8');\n            await rename(tmpPath, this.switchablePath());",
    'await qqAtomicText(this.switchablePath(), JSON.stringify(payload, null, 2));'
  )
  for (const label of ['mapping', 'retired-sessions', 'switchable-sessions']) {
    replace(
      "this.deps.log('warn', '" + label + " save failed: ' + describeError(error));",
      "this.deps.log('warn', '" +
        label +
        " save failed: ' + describeError(error));\n            this.deps.px.persistenceError(error);"
    )
  }
  replace(
    'await this.mappingLoaded;',
    'await this.mappingLoaded;\n        const restored = this.chats.get(chatId);\n        if (restored !== undefined) return restored;'
  )
  replace(
    'async ensureChat(chatId, nickname) {',
    `async ensureChat(chatId, nickname) {
        const previous = this.chats.get(chatId);
        if (previous && this.deps.agents.get(previous.sessionId) !== previous.agent) {
            this.chats.delete(chatId);
            this.bySession.delete(previous.sessionId);
            this.deps.onChatRemoved(previous);
            this.clearInterimTimers(previous);
            this.evictedChats.set(chatId, { session: previous.sessionId, interimOverride: previous.interimOverride,
                goal: this.chatSettings.get(chatId)?.goal, workspacePath: this.chatSettings.get(chatId)?.workspacePath });
            void previous.dispose().catch(error => this.deps.log('warn', 'disposed QQ overlay cleanup failed: ' + describeError(error)));
        }`
  )
  replace('modelWiring() {', 'modelWiring(sessionId) {')
  replace(
    'modelWiring(sessionId) {',
    'pxModel(ctx, _sessionId) { installModelSelection(ctx); }\n    modelWiring(sessionId) {'
  )
  code = replaceExactCount(
    code,
    'this.modelWiring();',
    'this.modelWiring(sessionId);',
    2,
    'QQ model wiring anchor mismatch'
  )
  replace(
    'const selection = this.deps.defaultModel?.();\n        const agentOptions = {};',
    'const selection = this.deps.px.modelSelection(sessionId, this.deps.defaultModel?.())?.current;\n        const agentOptions = {};'
  )
  replace('buildSetup(chatId, recordedPreset) {', 'buildSetup(chatId, recordedPreset, sessionId) {')
  replace(
    'this.deps.installChannelScope(agentCtx, chatId);',
    'this.deps.installChannelScope(agentCtx, sessionId, chatId);'
  )
  replace(
    'await this.joinPreset(agentCtx, recordedPreset);',
    'await this.joinPreset(agentCtx, recordedPreset ?? this.deps.px.preset(chatId));'
  )
  replace(
    'const setup = this.buildSetup(chatId);',
    'const setup = this.buildSetup(chatId, undefined, sessionId);'
  )
  replace(
    'handle = await this.deps.agents.create({\n                sessionId,',
    'this.deps.px.prepareSession(sessionId, chatId);\n            handle = await this.deps.agents.create({\n                sessionId,'
  )
  replace(
    'handle = await this.deps.agents.create({\n                sessionId: fallbackId,',
    'this.deps.px.prepareSession(fallbackId, chatId);\n            handle = await this.deps.agents.create({\n                sessionId: fallbackId,'
  )
  replace(
    'sessionId: fallbackId,\n                meta,\n                agentOptions,\n                setup,',
    'sessionId: fallbackId,\n                meta,\n                agentOptions,\n                setup: this.buildSetup(chatId, undefined, fallbackId),'
  )
  replace(
    'async resumeChat(chatId, sessionId) {',
    'async resumeChat(chatId, sessionId) {\n        this.deps.px.prepareSession(sessionId, chatId);'
  )
  const chatRegistration = 'this.chats.set(chatId, chat);'
  code = replaceExactCount(
    code,
    chatRegistration,
    'this.deps.px.labelSession(chat.agent, chatId, chat.lastNickname);\n        ' + chatRegistration,
    2,
    'QQ chat title anchor mismatch'
  )
  replace(
    'const handle = await this.deps.agents.resume({',
    'const existing = this.deps.agents.get(sessionId);\n        const handle = existing ? await this.deps.px.borrow(existing, (agentCtx) => {\n            this.deps.installChannelScope(agentCtx, sessionId, chatId);\n            installModelSelection(agentCtx);\n        }) : await this.deps.agents.resume({'
  )
  replace(
    'setup: this.buildSetup(chatId, recordedPreset),',
    'setup: this.buildSetup(chatId, recordedPreset, sessionId),'
  )
  replace(
    "const chat = this.createChatAgent(chatId, handle, '');\n        try {\n            await handle.agent.whenIdle();",
    "const chat = this.createChatAgent(chatId, handle, '');\n        try {\n            if (!existing) await handle.agent.whenIdle();"
  )
  replace(
    'if (chat !== undefined && chat.busy) {',
    `const targetAgent = this.deps.agents.get(target);
        const occupied = agent => agent && (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length);
        if (occupied(targetAgent) || (chat !== undefined && (chat.busy || occupied(chat.agent)))) {`
  )
  replace(
    'async resolvePresetId(chatId) {',
    'async resolvePresetId(chatId) {\n        const scoped = this.deps.px.preset(chatId);\n        if (scoped) return scoped;'
  )
  replace(
    "this.deps.log('warn', 'agent preset mount failed (tools fall back to the global layer): ' + describeError(error));",
    "this.deps.log('warn', 'QQ agent preset activation failed: ' + describeError(error));\n            throw error;"
  )
  replace(
    'async switchSession(chatId, targetSessionId) {',
    'async pxAdopt(chatId, targetSessionId) {\n        this.deps.px.prepareSession(targetSessionId, chatId);\n        this.recordSwitchable(chatId, targetSessionId);\n        return this.switchSession(chatId, targetSessionId);\n    }\n    async switchSession(chatId, targetSessionId) {'
  )
  return code
}
