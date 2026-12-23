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
    '只读汇总当前身份可见的项目、训练、评测与部署证据；不替学生提交任务，也不触发真机动作。': 'Read-only summary of the projects, training, evaluation and deployment evidence visible to the current identity; it never submits tasks for students or triggers actions on real hardware.',
    '刷新': 'Refresh',
    '导出班级 CSV': 'Export class CSV',
    '导出班级报告 HTML': 'Export class report HTML',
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
