// How much an import candidate looks like a library book (server/likeness.js).
import assert from 'node:assert/strict';
import { likeness, bestMatch } from '../server/likeness.js';

const book = { id: 1, title: 'The Way of Kings', author: 'Brandon Sanderson', series: 'Stormlight', series_no: 1 };
const lib = [book, { id: 2, title: 'Words of Radiance', author: 'Brandon Sanderson', series: 'Stormlight', series_no: 2 }];

// the same book, tagged a little differently
assert.ok(likeness({ album: 'The Way of Kings (Unabridged)', artist: 'Sanderson, Brandon', seriesNo: 1 }, book) >= 95);
// only the folder name and the folder it sits in to go on
assert.ok(likeness({ name: '01 - The Way of Kings', where: 'Brandon Sanderson / Stormlight / 01 - The Way of Kings' }, book) >= 90);
// the same series, another book: no match at all
assert.equal(bestMatch({ album: 'Oathbringer', artist: 'Brandon Sanderson', seriesNo: 3 }, lib), null);
// numbered parts with near-identical titles are not the same book
assert.ok(likeness({ album: 'Stormlight Book 2', artist: 'Brandon Sanderson', seriesNo: 2 },
  { title: 'Stormlight Book 1', author: 'Brandon Sanderson', series_no: 1 }) < 50);
// the best one wins
assert.equal(bestMatch({ album: 'Words of Radiance', artist: 'B. Sanderson' }, lib).book.id, 2);
// another author with the same title still shows, but lower
const other = likeness({ album: 'The Way of Kings', artist: 'Someone Else' }, book);
assert.ok(other >= 50 && other < 90, String(other));
console.log('likeness: ok');
