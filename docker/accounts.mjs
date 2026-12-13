import {readFileSync} from 'node:fs';
const accounts=JSON.parse(readFileSync('.runtime/course-local.json'));
for (const role of ['player1','player2','player3','observer']) console.log(role, accounts[role]);
