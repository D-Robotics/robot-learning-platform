// English messages for `classroom.html`, keyed by the Chinese source; see i18n.js.
// Keys are refreshed with `npm run i18n -- dump <file>`; translations are written here.
(function (root) {
  'use strict';
  const messages = {
    '教师班级视图 · RDK Robot Learning': 'Teacher class view · RDK Robot Learning',
    '跳到班级内容': 'Skip to class content',
    '教师班级视图': 'Teacher class view',
    '快捷导航': 'Quick navigation',
    '总览': 'Overview',
    '训练': 'Training',
    '评测': 'Evaluation',
    '记录': 'Records',
    '正在读取班级进度': 'Loading class progress',
    '切换明暗主题': 'Toggle light and dark theme',
    '班级进度': 'Class progress',
    '只读查看各项目的进度和待办事项。': 'View project progress and next steps in read-only mode.',
    '刷新': 'Refresh',
    '导出 CSV': 'Export CSV',
    '下载报告': 'Download report',
    '班级概览': 'Class overview',
    '项目': 'Projects',
    '运行': 'Runs',
    '已交付项目': 'Delivered projects',
    '项目进度表': 'Project progress table',
    '阶段': 'Stage',
    '部署': 'Deployment',
    '最近活动': 'Recent activity',
    '卡点 / 下一步': 'Blockers / next step',
    '详情': 'Details',
    '正在读取…': 'Loading…',
  };
  if (typeof module === 'object' && module.exports) module.exports = messages;
  if (root.SimI18n) root.SimI18n.register('en', messages);
})(typeof globalThis !== 'undefined' ? globalThis : window);
