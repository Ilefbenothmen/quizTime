'use strict';
const crypto = require('crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

if (config.DATABASE_PATH !== ':memory:') {
  fs.mkdirSync(path.dirname(config.DATABASE_PATH), { recursive: true });
}

const database = new DatabaseSync(config.DATABASE_PATH);
database.exec(`
  PRAGMA foreign_keys = ON;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    owner_id TEXT NOT NULL REFERENCES users(id),
    questions_json TEXT NOT NULL
  );
`);

const insertUser = database.prepare(
  'INSERT INTO users (id, username, username_key, password_hash) VALUES (?, ?, ?, ?)',
);
const findUserByUsernameStatement = database.prepare(
  'SELECT id, username, password_hash AS passwordHash FROM users WHERE username_key = ?',
);
const getUserByIdStatement = database.prepare(
  'SELECT id, username, password_hash AS passwordHash FROM users WHERE id = ?',
);
const insertQuiz = database.prepare(
  'INSERT INTO quizzes (id, title, owner_id, questions_json) VALUES (?, ?, ?, ?)',
);
const getQuizStatement = database.prepare(
  'SELECT id, title, owner_id AS ownerId, questions_json AS questionsJson FROM quizzes WHERE id = ?',
);
const listQuizzesByOwnerStatement = database.prepare(
  'SELECT id, title, owner_id AS ownerId, questions_json AS questionsJson FROM quizzes WHERE owner_id = ?',
);
const updateQuizQuestions = database.prepare(
  'UPDATE quizzes SET questions_json = ? WHERE id = ?',
);

function mapUser(row) {
  return row ? { id: row.id, username: row.username, passwordHash: row.passwordHash } : undefined;
}

function mapQuiz(row) {
  return row
    ? { id: row.id, title: row.title, ownerId: row.ownerId, questions: JSON.parse(row.questionsJson) }
    : undefined;
}

function createUser(username, passwordHash) {
  const user = { id: crypto.randomUUID(), username, passwordHash };
  insertUser.run(user.id, username, username.toLowerCase(), passwordHash);
  return user;
}

function findUserByUsername(username) {
  return mapUser(findUserByUsernameStatement.get(String(username).toLowerCase()));
}

function getUserById(id) {
  return mapUser(getUserByIdStatement.get(id));
}

function createQuiz({ title, ownerId, questions }) {
  const quiz = { id: crypto.randomUUID(), title, ownerId, questions };
  insertQuiz.run(quiz.id, title, ownerId, JSON.stringify(questions));
  return quiz;
}

function getQuiz(id) {
  return mapQuiz(getQuizStatement.get(id));
}

function listQuizzesByOwner(ownerId) {
  return listQuizzesByOwnerStatement.all(ownerId).map(mapQuiz);
}

function addQuestion(quizId, question) {
  const quiz = getQuiz(quizId);
  if (!quiz) throw new Error(`Quiz introuvable : ${quizId}`);
  quiz.questions.push(question);
  updateQuizQuestions.run(JSON.stringify(quiz.questions), quizId);
}

module.exports = { createUser, findUserByUsername, getUserById, createQuiz, getQuiz, listQuizzesByOwner, addQuestion };
