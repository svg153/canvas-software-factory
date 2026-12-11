import test from 'node:test';
import assert from 'node:assert/strict';
import { quote } from './src/quote.mjs';
test('ordinary price includes fictional tax',()=>assert.equal(quote(10000,false),12000));
test('loyalty discount precedes tax',()=>assert.equal(quote(10000,true),10800));
test('round to cents',()=>assert.equal(quote(101,true),109));
test('invalid inputs',()=>{ for(const v of [-1,1.5,NaN,100000001]) assert.throws(()=>quote(v,true),RangeError); });
