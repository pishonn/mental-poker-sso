#include "prover.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>

#define WITNESS_LIMIT (10 * 1024 * 1024)

int main(int argc, char **argv) {
    if (argc != 2) return 2;
    struct rlimit no_core = {0, 0};
    if (setrlimit(RLIMIT_CORE, &no_core) != 0) return 2;
    unsigned char *witness = malloc(WITNESS_LIMIT + 1);
    if (witness == NULL) return 2;
    size_t size = fread(witness, 1, WITNESS_LIMIT + 1, stdin);
    int result = 2;
    if (ferror(stdin) || size < 76 || size > WITNESS_LIMIT || memcmp(witness, "wtns", 4) != 0) goto cleanup;

    char proof[4096], public_signals[2048], error[256];
    unsigned long long proof_size = sizeof(proof), public_size = sizeof(public_signals);
    if (groth16_prover_zkey_file(argv[1], witness, size, proof, &proof_size, public_signals, &public_size,
                               error, sizeof(error)) != PROVER_OK) goto cleanup;
    if (proof_size >= sizeof(proof) || public_size >= sizeof(public_signals)) goto cleanup;
    if (printf("{\"proof\":%.*s,\"publicSignals\":%.*s}\n", (int)proof_size, proof,
               (int)public_size, public_signals) < 0) goto cleanup;
    result = 0;
cleanup:
    for (size_t i = 0; i < size; ++i) ((volatile unsigned char *)witness)[i] = 0;
    free(witness);
    return result;
}
