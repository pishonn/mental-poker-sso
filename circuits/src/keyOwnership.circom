pragma circom 2.1.6;

include "common.circom";

template KeyOwnership() {
    signal input ctx;
    signal input pkX;
    signal input pkY;
    signal input ctxTag;
    signal input secret;

    component context = ContextTag();
    context.ctx <== ctx;
    context.tag <== ctxTag;

    component scalar = PrivateScalar();
    scalar.scalar <== secret;
    component key = BaseMul();
    key.bits <== scalar.bits;
    pkX === key.point[0];
    pkY === key.point[1];
}

component main {public [ctx, pkX, pkY, ctxTag]} = KeyOwnership();
