// Fail instead of falling back to a full copy when APFS cloning is unavailable.
#include <sys/clonefile.h>
int main(int argc, char **argv) {
    if (argc != 3) return 2;
    return clonefile(argv[1], argv[2], CLONE_NOFOLLOW) == 0 ? 0 : 1;
}
