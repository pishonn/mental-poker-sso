pragma circom 2.1.6;

include "circomlib/circuits/babyjub.circom";
include "circomlib/circuits/comparators.circom";
include "circomlib/circuits/escalarmulfix.circom";
include "circomlib/circuits/poseidon.circom";

function subOrder() {
    return 2736030358979909402780800718157159386076813972158567259200215660948447373041;
}

template PrivateScalar() {
    signal input scalar;
    signal output bits[251];

    component split = Num2Bits(251);
    split.in <== scalar;
    bits <== split.out;

    component upper = LessThan(251);
    upper.in[0] <== scalar;
    upper.in[1] <== subOrder();
    upper.out === 1;

    component zero = IsZero();
    zero.in <== scalar;
    zero.out === 0;
}

template NonIdentity() {
    signal input x;
    // In the prime-order subgroup x=0 can only be the identity.
    component zero = IsZero();
    zero.in <== x;
    zero.out === 0;
}

template PrimeSubgroup() {
    signal input point[2];
    signal input lift[2];

    // [8] maps every point on the curve into the prime-order subgroup.
    component onCurve = BabyCheck();
    onCurve.x <== lift[0];
    onCurve.y <== lift[1];
    component dbl[3];
    for (var i = 0; i < 3; i++) {
        dbl[i] = BabyDbl();
        if (i == 0) {
            dbl[i].x <== lift[0];
            dbl[i].y <== lift[1];
        } else {
            dbl[i].x <== dbl[i-1].xout;
            dbl[i].y <== dbl[i-1].yout;
        }
    }
    point[0] === dbl[2].xout;
    point[1] === dbl[2].yout;
}

template ContextTag() {
    signal input ctx;
    signal input tag;

    component digest = Poseidon(2);
    digest.inputs[0] <== 1;
    digest.inputs[1] <== ctx;
    digest.out === tag;
}

template BaseMul() {
    signal input bits[251];
    signal output point[2];

    var base[2] = [
        5299619240641551281634865583518297030282874472190772894086521144482721001553,
        16950150798460657717958625567821834550301663161624707787222815936182638968203
    ];
    component mul = EscalarMulFix(251, base);
    mul.e <== bits;
    point <== mul.out;
}

template PointPowers() {
    signal input point[2];
    signal output powers[251][2];

    powers[0] <== point;
    component dbl[250];
    for (var i = 0; i < 250; i++) {
        dbl[i] = BabyDbl();
        dbl[i].x <== powers[i][0];
        dbl[i].y <== powers[i][1];
        powers[i+1][0] <== dbl[i].xout;
        powers[i+1][1] <== dbl[i].yout;
    }
}

template MultiplyPowers() {
    signal input powers[251][2];
    signal input bits[251]; // Always connected to PrivateScalar.
    signal output point[2];

    signal acc[252][2];
    acc[0][0] <== 0;
    acc[0][1] <== 1;
    component add[251];
    for (var i = 0; i < 251; i++) {
        add[i] = BabyAdd();
        add[i].x1 <== acc[i][0];
        add[i].y1 <== acc[i][1];
        add[i].x2 <== powers[i][0];
        add[i].y2 <== powers[i][1];
        acc[i+1][0] <== acc[i][0] + bits[i] * (add[i].xout - acc[i][0]);
        acc[i+1][1] <== acc[i][1] + bits[i] * (add[i].yout - acc[i][1]);
    }
    point <== acc[251];
}

template DeckLeaf() {
    signal input index;
    signal input ciphertext[4];
    signal output leaf;

    component hash = Poseidon(5);
    hash.inputs[0] <== index;
    for (var i = 0; i < 4; i++) {
        hash.inputs[i+1] <== ciphertext[i];
    }
    leaf <== hash.out;
}

template DeckRoot() {
    signal input deck[52][4];
    signal output root;

    signal tree[128];
    tree[0] <== 0;
    // Heap layout, positions 64..127 are the leaves.
    component leaves[52];
    for (var i = 0; i < 52; i++) {
        leaves[i] = DeckLeaf();
        leaves[i].index <== i;
        leaves[i].ciphertext <== deck[i];
        tree[64+i] <== leaves[i].leaf;
    }
    for (var i = 116; i < 128; i++) {
        tree[i] <== 0;
    }

    component nodes[63];
    for (var i = 63; i > 0; i--) {
        nodes[i-1] = Poseidon(2);
        nodes[i-1].inputs[0] <== tree[2*i];
        nodes[i-1].inputs[1] <== tree[2*i+1];
        tree[i] <== nodes[i-1].out;
    }
    root <== tree[1];
}
