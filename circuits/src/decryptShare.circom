pragma circom 2.1.6;

include "common.circom";

template DecryptShare() {
    signal input ctx;
    signal input deckRoot;
    signal input index;
    signal input pkX;
    signal input pkY;
    signal input Rx;
    signal input Ry;
    signal input Sx;
    signal input Sy;
    signal input shareX;
    signal input shareY;
    signal input ctxTag;

    signal input secret;
    signal input siblings[6]; // Leaf level first.
    signal input rLift[2];
    signal input sLift[2];

    component context = ContextTag();
    context.ctx <== ctx;
    context.tag <== ctxTag;

    component leaf = DeckLeaf();
    leaf.index <== index;
    leaf.ciphertext <== [Rx, Ry, Sx, Sy];

    component bits = Num2Bits(6);
    bits.in <== index;
    component inDeck = LessThan(6);
    inDeck.in[0] <== index;
    inDeck.in[1] <== 52;
    inDeck.out === 1;

    signal path[7];
    signal swap[6];
    path[0] <== leaf.leaf;
    component parent[6];
    for (var i = 0; i < 6; i++) {
        swap[i] <== bits.out[i] * (siblings[i] - path[i]);
        parent[i] = Poseidon(2);
        parent[i].inputs[0] <== path[i] + swap[i];
        parent[i].inputs[1] <== siblings[i] - swap[i];
        path[i+1] <== parent[i].out;
    }
    path[6] === deckRoot;

    component r = PrimeSubgroup();
    r.point <== [Rx, Ry];
    r.lift <== rLift;
    component nonIdentity = NonIdentity();
    nonIdentity.x <== Rx;
    component s = PrimeSubgroup();
    s.point <== [Sx, Sy];
    s.lift <== sLift;

    component scalar = PrivateScalar();
    scalar.scalar <== secret;
    component key = BaseMul();
    key.bits <== scalar.bits;
    pkX === key.point[0];
    pkY === key.point[1];

    component powers = PointPowers();
    powers.point <== [Rx, Ry];
    component share = MultiplyPowers();
    share.powers <== powers.powers;
    share.bits <== scalar.bits;
    shareX === share.point[0];
    shareY === share.point[1];
}

component main {public [ctx, deckRoot, index, pkX, pkY, Rx, Ry, Sx, Sy, shareX, shareY, ctxTag]} = DecryptShare();
