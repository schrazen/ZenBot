'use strict';

process.env.ZENBOT_NO_FILE_LOG = '1';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SelfUpgradeService = require('../src/services/selfUpgradeService');

const MEMORY_INDEX_PATH = path.resolve(__dirname, '../src/services/memory/index.js');
const SELF_UPGRADE_PATH = path.resolve(__dirname, '../src/services/selfUpgradeService.js');

test('source files do not tell Lance to reply yes or bare approve or !approve', () => {
    for (const filePath of [MEMORY_INDEX_PATH, SELF_UPGRADE_PATH]) {
        const src = fs.readFileSync(filePath, 'utf8');
        assert.doesNotMatch(src, /\b(?:reply|respond)[^\n]*\byes\b/i, `${path.basename(filePath)} still suggests replying yes`);
        assert.doesNotMatch(src, /reply\s+[*`'"]*approve[*`'"]*(?!\s+upg_)/i, `${path.basename(filePath)} still suggests bare approve`);
        assert.doesNotMatch(src, /!approve/i, `${path.basename(filePath)} still suggests !approve`);
    }
});

test('buildProposalEmbed uses explicit proposal ID and buttons', (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-upg-wording-'));
    t.after(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
    });

    const service = new SelfUpgradeService({
        config: {},
        workspaceService: { rootDir: tmpDir },
        client: null,
        storagePath: path.join(tmpDir, 'pending_upgrades.json')
    });

    const single = {
        id: 'upg_test_42',
        filePath: 'src/example.js',
        operation: 'edit',
        reason: 'Fix typo',
        diffPreview: '- a\n+ b'
    };

    const singleEmbed = service.buildProposalEmbed(single).toJSON();
    const singleField = singleEmbed.fields.find(f => /respond/i.test(f.name));
    assert.ok(singleField, 'expected How to Respond field');
    assert.match(singleField.value, /Approve & Apply/);
    assert.match(singleField.value, /Reject/);
    assert.match(singleField.value, /approve upg_test_42/);
    assert.match(singleField.value, /reject upg_test_42/);
    assert.doesNotMatch(singleField.value, /\byes\b/i);
    assert.doesNotMatch(singleField.value, /!approve/i);

    const multiEmbed = service.buildProposalEmbed([
        single,
        { id: 'upg_test_43', filePath: 'src/other.js', operation: 'edit', reason: 'Second', diffPreview: '- c\n+ d' }
    ]).toJSON();
    const multiField = multiEmbed.fields.find(f => /respond/i.test(f.name));
    assert.ok(multiField, 'expected How to Respond field for multiple proposals');
    assert.match(multiField.value, /approve upg_/);
    assert.match(multiField.value, /reject upg_/);
    assert.doesNotMatch(multiField.value, /\byes\b/i);
    assert.doesNotMatch(multiField.value, /!approve/i);
});
