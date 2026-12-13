pragma circom 2.1.6;

include "common.circom";

function factorial(n) {
    var result = 1;
    for (var i = 2; i <= n; i++) result *= i;
    return result;
}

// Sample a rank in [0, 52!) without modulo bias. The bound is
// floor(Fr / 52!) * 52!; five consecutive rejections have probability < 2^-140
// for independent uniform field outputs. Reject that case deterministically.
template ShuffleRank() {
    var count = factorial(52);
    var quotientLimit = 271370419;
    var bound = quotientLimit * count;
    signal input ctx;
    signal input secret;
    signal input rank;

    component sample[5];
    component bits[5];
    component tooHigh[5];
    signal unused[6];
    signal take[5];
    signal picked[5];
    unused[0] <== 1;
    var sum = 0;
    for (var i = 0; i < 5; i++) {
        sample[i] = Poseidon(4);
        sample[i].inputs <== [3, secret, ctx, i];
        bits[i] = Num2Bits_strict();
        bits[i].in <== sample[i].out;
        tooHigh[i] = CompConstant(bound - 1);
        tooHigh[i].in <== bits[i].out;
        take[i] <== unused[i] * (1 - tooHigh[i].out);
        unused[i+1] <== unused[i] - take[i];
        picked[i] <== take[i] * sample[i].out;
        sum += picked[i];
    }
    unused[5] === 0;
    signal selected <== sum;
    signal quotient <-- selected \ count;
    component quotientBits = Num2Bits(29);
    quotientBits.in <== quotient;
    component quotientRange = LessThan(29);
    quotientRange.in <== [quotient, quotientLimit];
    quotientRange.out === 1;
    // The permutation constraints bound rank below count, so neither side
    // can reach Fr. This equality is also an integer equality.
    selected === quotient * count + rank;
}

template Shuffle() {
    signal input ctx;
    signal input prevRoot;
    signal input nextRoot;
    signal input jointPkX;
    signal input jointPkY;
    signal input ctxTag;

    signal input oldDeck[52][4];
    signal input newDeck[52][4];
    signal input permutation[52][52]; // Row = output, column = input.
    signal input randomizers[52];
    signal input shuffleSecret;
    signal input jointLift[2];
    signal input oldRLifts[52][2];
    signal input oldSLifts[52][2];

    component secret = PrivateScalar();
    secret.scalar <== shuffleSecret;
    component publicKey = BaseMul();
    publicKey.bits <== secret.bits;
    component context = Poseidon(5);
    context.inputs <== [2, ctx, publicKey.point[0], publicKey.point[1], 0];
    context.out === ctxTag;
    component before = DeckRoot();
    before.deck <== oldDeck;
    prevRoot === before.root;
    component after = DeckRoot();
    after.deck <== newDeck;
    nextRoot === after.root;

    component joint = PrimeSubgroup();
    joint.point <== [jointPkX, jointPkY];
    joint.lift <== jointLift;
    component nonIdentityJoint = NonIdentity();
    nonIdentityJoint.x <== jointPkX;
    component powers = PointPowers();
    powers.point <== [jointPkX, jointPkY];

    component oldR[52];
    component oldS[52];
    for (var i = 0; i < 52; i++) {
        oldR[i] = PrimeSubgroup();
        oldR[i].point <== [oldDeck[i][0], oldDeck[i][1]];
        oldR[i].lift <== oldRLifts[i];
        oldS[i] = PrimeSubgroup();
        oldS[i].point <== [oldDeck[i][2], oldDeck[i][3]];
        oldS[i].lift <== oldSLifts[i];

        var columnSum = 0;
        for (var j = 0; j < 52; j++) {
            columnSum += permutation[j][i];
        }
        columnSum === 1;
    }

    signal select[52][52][4];
    signal selected[52][4];
    component scalar[52];
    component maskR[52];
    component maskS[52];
    component rerandomR[52];
    component rerandomS[52];
    component nonIdentityR[52];
    signal remaining[53][52];
    signal digitPart[52][52];
    var rank = 0;
    for (var i = 0; i < 52; i++) remaining[0][i] <== 1;
    for (var i = 0; i < 52; i++) {
        var rowSum = 0;
        var prefix = 0;
        var digit = 0;
        for (var j = 0; j < 52; j++) {
            permutation[i][j] * (permutation[i][j] - 1) === 0;
            rowSum += permutation[i][j];
            digitPart[i][j] <== permutation[i][j] * prefix;
            digit += digitPart[i][j];
            prefix += remaining[i][j];
            remaining[i+1][j] <== remaining[i][j] - permutation[i][j];
            for (var k = 0; k < 4; k++) {
                select[i][j][k] <== permutation[i][j] * oldDeck[j][k];
            }
        }
        rowSum === 1;
        // Position of this source index among the yet-unused source indices.
        rank += digit * factorial(51 - i);
        for (var k = 0; k < 4; k++) {
            var sum = 0;
            for (var j = 0; j < 52; j++) {
                sum += select[i][j][k];
            }
            selected[i][k] <== sum;
        }

        scalar[i] = PrivateScalar();
        scalar[i].scalar <== randomizers[i];
        maskR[i] = BaseMul();
        maskR[i].bits <== scalar[i].bits;
        maskS[i] = MultiplyPowers();
        maskS[i].powers <== powers.powers;
        maskS[i].bits <== scalar[i].bits;

        rerandomR[i] = BabyAdd();
        rerandomR[i].x1 <== selected[i][0];
        rerandomR[i].y1 <== selected[i][1];
        rerandomR[i].x2 <== maskR[i].point[0];
        rerandomR[i].y2 <== maskR[i].point[1];
        newDeck[i][0] === rerandomR[i].xout;
        newDeck[i][1] === rerandomR[i].yout;
        nonIdentityR[i] = NonIdentity();
        nonIdentityR[i].x <== newDeck[i][0];

        rerandomS[i] = BabyAdd();
        rerandomS[i].x1 <== selected[i][2];
        rerandomS[i].y1 <== selected[i][3];
        rerandomS[i].x2 <== maskS[i].point[0];
        rerandomS[i].y2 <== maskS[i].point[1];
        newDeck[i][2] === rerandomS[i].xout;
        newDeck[i][3] === rerandomS[i].yout;
    }
    component order = ShuffleRank();
    order.ctx <== ctx;
    order.secret <== shuffleSecret;
    order.rank <== rank;
}

component main {public [ctx, prevRoot, nextRoot, jointPkX, jointPkY, ctxTag]} = Shuffle();
